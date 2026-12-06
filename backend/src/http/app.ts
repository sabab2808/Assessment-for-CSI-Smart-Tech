import Fastify, { type FastifyReply } from "fastify";
import cors from "@fastify/cors";
import fastifyStatic from "@fastify/static";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { SafetyViolation, type Input } from "../domain/engine.js";
import { openDatabase } from "../infra/database.js";
import { InterlockStore, VersionConflict } from "../infra/store.js";
import { steadyClock } from "../infra/clock.js";
import { AlreadyExists, InterlockService, NotFound } from "../application/service.js";
import { DEFAULT_PROFILE } from "../application/ports.js";
import { junctionView } from "./view.js";
import {
  controllerAck,
  controllerProfile,
  createJunction,
  historyQuery,
  idParam,
  operatorCommand,
  statsQuery,
  telemetryBody,
  zodMessage,
  type TelemetryEvent,
} from "./schemas.js";

export interface AppOptions {
  dbPath?: string;
  clock?: () => number;
  /** scheduler tick interval; 0 disables the background ticker (tests drive ticks themselves) */
  tickMs?: number;
  logger?: boolean;
  /** serve the built operator console from this folder */
  staticDir?: string;
  seed?: boolean;
  /** live-stream heartbeat interval; the console treats ~2.5 missed pings as a dead stream */
  streamHeartbeatMs?: number;
  /** exact browser origins allowed to call the API (CORS); undefined = any origin, for development */
  corsOrigins?: string[];
}

const fail = (reply: FastifyReply, http: number, code: string, message: string, extra: object = {}) =>
  reply.code(http).send({ error: { code, message }, ...extra });

export async function buildApp(opts: AppOptions = {}) {
  const clock = opts.clock ?? steadyClock();
  const heartbeatMs = opts.streamHeartbeatMs ?? 5_000;
  const app = Fastify({ logger: opts.logger ?? false, forceCloseConnections: true });
  const store = new InterlockStore(openDatabase(opts.dbPath));
  const service = new InterlockService(store, clock, (e) => app.log.error(e));
  await service.boot(opts.seed ?? true);
  if (opts.tickMs) service.startTicker(opts.tickMs);

  const streams = new Set<ServerResponse>();
  const delayedAcks = new Set<NodeJS.Timeout>();
  app.addHook("onClose", async () => {
    service.close();
    for (const t of delayedAcks) clearTimeout(t);
    for (const s of streams) s.end();
    store.db.close();
  });

  // The console is served from another origin in production (Vercel), so the API answers CORS for
  // the listed origins only. The live stream writes its own headers and uses the same rule.
  const allowOrigin = (origin: string | undefined): origin is string =>
    !!origin && (!opts.corsOrigins || opts.corsOrigins.includes(origin));
  await app.register(cors, { origin: opts.corsOrigins ?? true });
  if (opts.staticDir && existsSync(opts.staticDir))
    await app.register(fastifyStatic, { root: opts.staticDir, wildcard: false });

  const view = (id: string) => junctionView(service.actor(id).state, clock(), service.profile(id));

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof NotFound) return fail(reply, 404, "JUNCTION_NOT_FOUND", `No junction '${error.message}'`);
    if (error instanceof SafetyViolation)
      return fail(reply, 409, "SAFETY_INTERLOCK_BLOCKED", `${error.code}: ${error.message}`);
    if (error instanceof VersionConflict) return fail(reply, 409, "VERSION_CONFLICT", "State changed concurrently; retry");
    const status = (error as { statusCode?: number }).statusCode;
    if (status && status < 500) return fail(reply, status, "BAD_REQUEST", (error as Error).message);
    request.log.error(error);
    return fail(reply, 500, "INTERNAL_ERROR", "Internal server error");
  });

  const params = (raw: unknown) => idParam.parse(raw).id;

  /* ------------------------------------------------------------- health */

  app.get("/health", async () => ({
    status: "ok",
    junctions: service.list().length,
    time: clock(),
  }));

  /* ---------------------------------------------------------- junctions */

  app.get("/api/junctions", async () => service.list().map((s) => view(s.config.id)));

  app.get("/api/junctions/:id", async (req) => view(params(req.params)));

  app.post("/api/junctions", async (req, reply) => {
    const p = createJunction.safeParse(req.body);
    if (!p.success) return fail(reply, 400, "VALIDATION_ERROR", zodMessage(p.error));
    const { controller, ...config } = p.data;
    try {
      await service.create(config, controller ?? DEFAULT_PROFILE);
    } catch (e) {
      if (e instanceof AlreadyExists) return fail(reply, 409, "JUNCTION_EXISTS", `Junction '${config.id}' already exists`);
      throw e;
    }
    return reply.code(201).send(view(config.id));
  });

  /* --------------------------------------------------------- live stream */

  app.get("/api/junctions/:id/stream", (req, reply) => {
    const id = params(req.params);
    const actor = service.actor(id);
    reply.hijack();
    const res = reply.raw;
    const origin = req.headers.origin;
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
      ...(allowOrigin(origin) ? { "access-control-allow-origin": origin, vary: "Origin" } : {}),
    });
    const push = () => res.write(`event: state\ndata: ${JSON.stringify(view(id))}\n\n`);
    push();
    const unsubscribe = actor.subscribe(push);
    // A named event rather than an SSE comment: comments never reach the page, so the console could not
    // tell a quiet stream from a dead one (half-open TCP, or a proxy that keeps its client side open after
    // the server dies) and would keep showing a frozen state as live. The console reconnects when pings stop.
    const heartbeat = setInterval(() => res.write(`event: ping\ndata: ${clock()}\n\n`), heartbeatMs);
    streams.add(res);
    req.raw.on("close", () => {
      unsubscribe();
      clearInterval(heartbeat);
      streams.delete(res);
    });
  });

  /* ---------------------------------------------------------- telemetry */

  async function ingest(ev: TelemetryEvent) {
    if (!service.has(ev.junction_id))
      return { http: 404, body: { event_id: ev.event_id, status: "rejected", error: { code: "JUNCTION_NOT_FOUND", message: `No junction '${ev.junction_id}'` } } };
    const input: Input = {
      type: ev.event_type,
      vehicleId: ev.vehicle_id,
      vehicleType: ev.vehicle_type,
      direction: ev.direction,
      sequence: ev.sequence_no,
    };
    const r = await service.submit(ev.junction_id, input, {
      telemetry: {
        eventId: ev.event_id,
        eventType: ev.event_type,
        vehicleId: ev.vehicle_id,
        vehicleType: ev.vehicle_type,
        direction: ev.direction,
        sequence: ev.sequence_no,
        eventTs: ev.timestamp,
      },
    });
    if (r.status === "duplicate")
      return { http: 200, body: { event_id: ev.event_id, status: "duplicate", outcome: r.original.outcome } };
    const d = r.decision;
    if (d.outcome === "REJECTED")
      return { http: 422, body: { event_id: ev.event_id, status: "rejected", outcome: d.outcome, error: d.rejection } };
    return {
      http: 200,
      body: { event_id: ev.event_id, status: d.outcome === "APPLIED" ? "accepted" : "ignored", outcome: d.outcome },
    };
  }

  app.post("/api/telemetry/events", async (req, reply) => {
    const p = telemetryBody.safeParse(req.body);
    if (!p.success) return fail(reply, 400, "VALIDATION_ERROR", zodMessage(p.error));
    if (Array.isArray(p.data)) {
      const results = [];
      for (const ev of p.data) results.push((await ingest(ev)).body); // in order, so sequence order is kept
      return { results };
    }
    const r = await ingest(p.data);
    if (r.http === 404) return reply.code(404).send(r.body);
    return reply.code(r.http).send({ ...r.body, state: view(p.data.junction_id) });
  });

  /* ---------------------------------------------------- operator commands */

  app.post("/api/junctions/:id/commands", async (req, reply) => {
    const id = params(req.params);
    service.actor(id);
    const p = operatorCommand.safeParse(req.body);
    if (!p.success) return fail(reply, 400, "VALIDATION_ERROR", zodMessage(p.error));
    const c = p.data;
    const commandId = c.command_id ?? randomUUID();
    const input: Input =
      c.type === "MANUAL_GREEN_REQUEST"
        ? { type: c.type, direction: c.direction, ttlMs: c.ttl_ms, operatorId: c.operator_id ?? null }
        : { type: c.type, operatorId: c.operator_id ?? null };
    const r = await service.submit(id, input, {
      command: {
        commandId,
        type: c.type,
        direction: c.type === "MANUAL_GREEN_REQUEST" ? c.direction : null,
        ttlMs: c.type === "MANUAL_GREEN_REQUEST" ? (c.ttl_ms ?? null) : null,
        operatorId: c.operator_id ?? null,
      },
    });
    if (r.status === "duplicate")
      return { command_id: commandId, status: "duplicate", original: r.original, state: view(id) };
    const d = r.decision;
    if (d.outcome === "REJECTED")
      return fail(reply, 409, d.rejection!.code, d.rejection!.message, { command_id: commandId, state: view(id) });
    return reply
      .code(d.outcome === "NOOP" ? 200 : 202)
      .send({ command_id: commandId, status: d.outcome === "NOOP" ? "noop" : "accepted", state: view(id) });
  });

  /* ---------------------------------------------------------- controller */

  app.post("/api/controller/ack", async (req, reply) => {
    const p = controllerAck.safeParse(req.body);
    if (!p.success) return fail(reply, 400, "VALIDATION_ERROR", zodMessage(p.error));
    const { junction_id, command_id, result, delay_ms, actual_signals } = p.data;
    const actor = service.actor(junction_id);
    const confirm = () => {
      const pending = actor.state.controller.pending;
      if (pending?.id === command_id) service.plc.noteManualAck(junction_id, actual_signals ?? pending.signals);
      return service.controllerResponse(junction_id, command_id, "ACK", actual_signals);
    };
    if (result === "DELAYED_ACK") {
      const delay = delay_ms ?? 1_000;
      const t = setTimeout(() => {
        delayedAcks.delete(t);
        void confirm().catch((e) => app.log.error(e));
      }, delay);
      delayedAcks.add(t);
      return reply.code(202).send({ status: "scheduled", fires_at: clock() + delay, state: view(junction_id) });
    }
    const r = result === "ACK" ? await confirm() : await service.controllerResponse(junction_id, command_id, result);
    const stale = r.status === "processed" && r.decision.outcome === "STALE";
    return { status: stale ? "stale" : "recorded", state: view(junction_id) };
  });

  app.get("/api/junctions/:id/controller", async (req) => {
    const id = params(req.params);
    const s = service.actor(id).state;
    return {
      status: s.controller.status,
      simulator: service.profile(id),
      outputs: service.plc.outputsOf(id),
      pending_command: view(id).controller.pending_command,
      recent_commands: store.controllerCommands(id, 25),
    };
  });

  app.put("/api/junctions/:id/controller", async (req, reply) => {
    const id = params(req.params);
    const p = controllerProfile.safeParse(req.body);
    if (!p.success) return fail(reply, 400, "VALIDATION_ERROR", zodMessage(p.error));
    return { simulator: service.setProfile(id, p.data), state: view(id) };
  });

  /* ------------------------------------------------------------- history */

  app.get("/api/junctions/:id/history", async (req, reply) => {
    const id = params(req.params);
    service.actor(id);
    const p = historyQuery.safeParse(req.query);
    if (!p.success) return fail(reply, 400, "VALIDATION_ERROR", zodMessage(p.error));
    return store.history(id, p.data);
  });

  app.get("/api/junctions/:id/history/facets", async (req) => {
    const id = params(req.params);
    service.actor(id);
    return store.historyFacets(id);
  });

  app.get("/api/junctions/:id/history/verify", async (req) => {
    const id = params(req.params);
    service.actor(id);
    return store.verifyAudit(id);
  });

  app.get("/api/junctions/:id/stats", async (req, reply) => {
    const id = params(req.params);
    service.actor(id);
    const p = statsQuery.safeParse(req.query);
    if (!p.success) return fail(reply, 400, "VALIDATION_ERROR", zodMessage(p.error));
    return { window_ms: p.data.window_ms, ...store.stats(id, clock() - p.data.window_ms) };
  });

  /** Development aid: run one scheduler tick now. The server also ticks on its own. */
  app.post("/api/junctions/:id/tick", async (req) => {
    const id = params(req.params);
    await service.tick(id);
    return view(id);
  });

  return { app, service, store };
}

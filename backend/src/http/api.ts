import { SafetyViolation, type Input } from "../domain/engine.js";
import { AlreadyExists, NotFound, type InterlockService } from "../application/service.js";
import { DEFAULT_PROFILE, VersionConflict, type StorePort } from "../application/ports.js";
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

/**
 * The REST API as plain functions: request in, status and JSON body out. No HTTP server here.
 * Fastify (app.ts) serves these routes on the network; the console's in-browser demo calls
 * the very same routes in-process. Validation, status codes and response bodies are therefore
 * identical in both, by construction.
 */

export interface ApiReply {
  status: number;
  body: unknown;
}

export interface ApiRequest {
  params: Record<string, string>;
  query: Record<string, unknown>;
  body: unknown;
}

export interface Route {
  method: "GET" | "POST" | "PUT";
  /** Fastify-style pattern, e.g. /api/junctions/:id */
  path: string;
  run(req: ApiRequest): Promise<ApiReply>;
}

export interface ApiDeps {
  service: InterlockService;
  store: StorePort;
  clock: () => number;
  onError?: (e: unknown) => void;
}

const reply = (body: unknown, status = 200): ApiReply => ({ status, body });
const fail = (status: number, code: string, message: string, extra: object = {}): ApiReply =>
  reply({ error: { code, message }, ...extra }, status);

class Invalid extends Error {}

/** The API's answer to a domain error, or null for an unexpected one (a 500). */
export function errorReply(error: unknown): ApiReply | null {
  if (error instanceof Invalid) return fail(400, "VALIDATION_ERROR", error.message);
  if (error instanceof NotFound) return fail(404, "JUNCTION_NOT_FOUND", `No junction '${error.message}'`);
  if (error instanceof SafetyViolation) return fail(409, "SAFETY_INTERLOCK_BLOCKED", `${error.code}: ${error.message}`);
  if (error instanceof VersionConflict) return fail(409, "VERSION_CONFLICT", "State changed concurrently; retry");
  return null;
}

/** Validated junction id from route params. */
export function junctionIdOf(params: unknown): string {
  const p = idParam.safeParse(params);
  if (!p.success) throw new Invalid(zodMessage(p.error));
  return p.data.id;
}

/** crypto.randomUUID needs a secure context in browsers; fall back to getRandomValues elsewhere. */
function newId(): string {
  const c = globalThis.crypto;
  if (typeof c?.randomUUID === "function") return c.randomUUID();
  const b = c.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export function createApi({ service, store, clock, onError = console.error }: ApiDeps) {
  const delayedAcks = new Set<ReturnType<typeof setTimeout>>();

  const view = (id: string) => junctionView(service.actor(id).state, clock(), service.profile(id));

  /** Push the junction's view now and on every committed change. Returns the unsubscribe function. */
  const watch = (id: string, push: (view: ReturnType<typeof junctionView>) => void) => {
    const actor = service.actor(id);
    push(view(id));
    return actor.subscribe(() => push(view(id)));
  };

  const route = (method: Route["method"], path: string, handle: (req: ApiRequest) => ApiReply | Promise<ApiReply>): Route => ({
    method,
    path,
    async run(req) {
      try {
        return await handle(req);
      } catch (error) {
        const known = errorReply(error);
        if (known) return known;
        throw error;
      }
    },
  });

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

  const routes: Route[] = [
    route("GET", "/health", () => reply({ status: "ok", junctions: service.list().length, time: clock() })),

    /* -------------------------------------------------------- junctions */

    route("GET", "/api/junctions", () => reply(service.list().map((s) => view(s.config.id)))),

    route("GET", "/api/junctions/:id", (req) => reply(view(junctionIdOf(req.params)))),

    route("POST", "/api/junctions", async (req) => {
      const p = createJunction.safeParse(req.body);
      if (!p.success) return fail(400, "VALIDATION_ERROR", zodMessage(p.error));
      const { controller, ...config } = p.data;
      try {
        await service.create(config, controller ?? DEFAULT_PROFILE);
      } catch (e) {
        if (e instanceof AlreadyExists) return fail(409, "JUNCTION_EXISTS", `Junction '${config.id}' already exists`);
        throw e;
      }
      return reply(view(config.id), 201);
    }),

    /* -------------------------------------------------------- telemetry */

    route("POST", "/api/telemetry/events", async (req) => {
      const p = telemetryBody.safeParse(req.body);
      if (!p.success) return fail(400, "VALIDATION_ERROR", zodMessage(p.error));
      if (Array.isArray(p.data)) {
        const results = [];
        for (const ev of p.data) results.push((await ingest(ev)).body); // in order, so sequence order is kept
        return reply({ results });
      }
      const r = await ingest(p.data);
      if (r.http === 404) return reply(r.body, 404);
      return reply({ ...r.body, state: view(p.data.junction_id) }, r.http);
    }),

    /* ------------------------------------------------ operator commands */

    route("POST", "/api/junctions/:id/commands", async (req) => {
      const id = junctionIdOf(req.params);
      service.actor(id);
      const p = operatorCommand.safeParse(req.body);
      if (!p.success) return fail(400, "VALIDATION_ERROR", zodMessage(p.error));
      const c = p.data;
      const commandId = c.command_id ?? newId();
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
        return reply({ command_id: commandId, status: "duplicate", original: r.original, state: view(id) });
      const d = r.decision;
      if (d.outcome === "REJECTED")
        return fail(409, d.rejection!.code, d.rejection!.message, { command_id: commandId, state: view(id) });
      return reply(
        { command_id: commandId, status: d.outcome === "NOOP" ? "noop" : "accepted", state: view(id) },
        d.outcome === "NOOP" ? 200 : 202,
      );
    }),

    /* ------------------------------------------------------- controller */

    route("POST", "/api/controller/ack", async (req) => {
      const p = controllerAck.safeParse(req.body);
      if (!p.success) return fail(400, "VALIDATION_ERROR", zodMessage(p.error));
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
          void confirm().catch(onError);
        }, delay);
        delayedAcks.add(t);
        return reply({ status: "scheduled", fires_at: clock() + delay, state: view(junction_id) }, 202);
      }
      const r = result === "ACK" ? await confirm() : await service.controllerResponse(junction_id, command_id, result);
      const stale = r.status === "processed" && r.decision.outcome === "STALE";
      return reply({ status: stale ? "stale" : "recorded", state: view(junction_id) });
    }),

    route("GET", "/api/junctions/:id/controller", (req) => {
      const id = junctionIdOf(req.params);
      const s = service.actor(id).state;
      return reply({
        status: s.controller.status,
        simulator: service.profile(id),
        outputs: service.plc.outputsOf(id),
        pending_command: view(id).controller.pending_command,
        recent_commands: store.controllerCommands(id, 25),
      });
    }),

    route("PUT", "/api/junctions/:id/controller", (req) => {
      const id = junctionIdOf(req.params);
      const p = controllerProfile.safeParse(req.body);
      if (!p.success) return fail(400, "VALIDATION_ERROR", zodMessage(p.error));
      return reply({ simulator: service.setProfile(id, p.data), state: view(id) });
    }),

    /* ---------------------------------------------------------- history */

    route("GET", "/api/junctions/:id/history", (req) => {
      const id = junctionIdOf(req.params);
      service.actor(id);
      const p = historyQuery.safeParse(req.query);
      if (!p.success) return fail(400, "VALIDATION_ERROR", zodMessage(p.error));
      return reply(store.history(id, p.data));
    }),

    route("GET", "/api/junctions/:id/history/facets", (req) => {
      const id = junctionIdOf(req.params);
      service.actor(id);
      return reply(store.historyFacets(id));
    }),

    route("GET", "/api/junctions/:id/history/verify", (req) => {
      const id = junctionIdOf(req.params);
      service.actor(id);
      return reply(store.verifyAudit(id));
    }),

    route("GET", "/api/junctions/:id/stats", (req) => {
      const id = junctionIdOf(req.params);
      service.actor(id);
      const p = statsQuery.safeParse(req.query);
      if (!p.success) return fail(400, "VALIDATION_ERROR", zodMessage(p.error));
      return reply({ window_ms: p.data.window_ms, ...store.stats(id, clock() - p.data.window_ms) });
    }),

    /** Development aid: run one scheduler tick now. The service also ticks on its own. */
    route("POST", "/api/junctions/:id/tick", async (req) => {
      const id = junctionIdOf(req.params);
      await service.tick(id);
      return reply(view(id));
    }),
  ];

  return {
    routes,
    view,
    watch,
    close() {
      for (const t of delayedAcks) clearTimeout(t);
      delayedAcks.clear();
    },
  };
}

export type Api = ReturnType<typeof createApi>;

/** Route one in-process request, as an HTTP server would. Used by the in-browser demo. */
export async function dispatch(routes: Route[], method: string, url: string, body: unknown): Promise<ApiReply> {
  const u = new URL(url, "http://in-process");
  for (const r of routes) {
    if (r.method !== method) continue;
    const params = matchPath(r.path, u.pathname);
    if (params) return r.run({ params, query: Object.fromEntries(u.searchParams), body });
  }
  return fail(404, "ROUTE_NOT_FOUND", `Route ${method}:${u.pathname} not found`);
}

function matchPath(pattern: string, path: string): Record<string, string> | null {
  const want = pattern.split("/");
  const got = path.split("/");
  if (want.length !== got.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < want.length; i++) {
    if (want[i].startsWith(":")) {
      try {
        params[want[i].slice(1)] = decodeURIComponent(got[i]);
      } catch {
        return null;
      }
    } else if (want[i] !== got[i]) return null;
  }
  return params;
}

import Fastify, { type FastifyReply } from "fastify";
import cors from "@fastify/cors";
import fastifyStatic from "@fastify/static";
import { existsSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { openDatabase } from "../infra/database.js";
import { InterlockStore } from "../infra/store.js";
import { steadyClock } from "../infra/clock.js";
import { InterlockService } from "../application/service.js";
import { createApi, errorReply, junctionIdOf } from "./api.js";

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

const fail = (reply: FastifyReply, http: number, code: string, message: string) =>
  reply.code(http).send({ error: { code, message } });

/**
 * The network adapter: Fastify serves the routes defined in api.ts, plus what only a server has
 * (CORS, the static console, the Server-Sent Events stream, process lifecycle).
 */
export async function buildApp(opts: AppOptions = {}) {
  const clock = opts.clock ?? steadyClock();
  const heartbeatMs = opts.streamHeartbeatMs ?? 5_000;
  const app = Fastify({ logger: opts.logger ?? false, forceCloseConnections: true });
  const store = new InterlockStore(openDatabase(opts.dbPath));
  const service = new InterlockService(store, clock, (e) => app.log.error(e));
  await service.boot(opts.seed ?? true);
  if (opts.tickMs) service.startTicker(opts.tickMs);
  const api = createApi({ service, store, clock, onError: (e) => app.log.error(e) });

  const streams = new Set<ServerResponse>();
  app.addHook("onClose", async () => {
    service.close();
    api.close();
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

  app.setErrorHandler((error, request, reply) => {
    const known = errorReply(error);
    if (known) return reply.code(known.status).send(known.body);
    const status = (error as { statusCode?: number }).statusCode;
    if (status && status < 500) return fail(reply, status, "BAD_REQUEST", (error as Error).message);
    request.log.error(error);
    return fail(reply, 500, "INTERNAL_ERROR", "Internal server error");
  });

  for (const route of api.routes)
    app.route({
      method: route.method,
      url: route.path,
      handler: async (req, reply) => {
        const r = await route.run({
          params: req.params as Record<string, string>,
          query: req.query as Record<string, unknown>,
          body: req.body,
        });
        return reply.code(r.status).send(r.body);
      },
    });

  /* --------------------------------------------------------- live stream */

  app.get("/api/junctions/:id/stream", (req, reply) => {
    const id = junctionIdOf(req.params);
    service.actor(id);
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
    const unsubscribe = api.watch(id, (view) => res.write(`event: state\ndata: ${JSON.stringify(view)}\n\n`));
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

  return { app, service, store };
}

import Fastify from "fastify";
import cors from "@fastify/cors";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import {
  DIRECTIONS,
  createState,
  type Config,
  type Input,
  type State,
} from "./domain/engine.js";
import { JunctionActor } from "./application/actor.js";
import { initSeed, loadAll, save, db } from "./infra/database.js";
export const app = Fastify({ logger: process.env.NODE_ENV !== "test" });
await app.register(cors, { origin: true });
app.setErrorHandler((error, request, reply) => {
  request.log.error(error);
  const code =
    error instanceof Error && error.message === "VERSION_CONFLICT"
      ? "VERSION_CONFLICT"
      : "INTERNAL_ERROR";
  reply.code(code === "VERSION_CONFLICT" ? 409 : 500).send({
    error: {
      code,
      message:
        code === "VERSION_CONFLICT"
          ? "State changed concurrently; retry the request"
          : "Internal server error",
    },
  });
});
initSeed();
const actors = new Map<string, JunctionActor>();
for (const s of loadAll()) {
  const a = new JunctionActor(s, process.env.AUTO_ACK !== "false");
  actors.set(s.config.id, a);
  void a.run({ type: "RECOVER" }).catch((e) => app.log.error(e));
}
const direction = z.enum(DIRECTIONS);
const actor = (id: string) => actors.get(id);
const err = (code: string, message: string) => ({ error: { code, message } });
app.get("/health", async () => ({ status: "ok" }));
app.get("/api/junctions", async () => [...actors.values()].map((a) => a.state));
app.get("/api/junctions/:id", async (req: any, reply) => {
  const a = actor(req.params.id);
  if (!a)
    return reply.code(404).send(err("JUNCTION_NOT_FOUND", "Unknown junction"));
  return a.state;
});
app.post("/api/junctions", async (req: any, reply) => {
  const schema = z
    .object({
      id: z.string().min(1),
      name: z.string().min(1),
      yellow_ms: z.number().int().positive().default(5000),
      all_red_ms: z.number().int().positive().default(2000),
      min_green_ms: z.number().int().positive().default(10000),
      max_green_ms: z.number().int().positive().default(60000),
      manual_override_ttl_ms: z.number().int().positive().default(30000),
      ack_timeout_ms: z.number().int().positive().default(5000),
      phase_groups: z
        .object({
          NS: z.array(direction).min(1),
          EW: z.array(direction).min(1),
        })
        .optional(),
      weights: z
        .object({
          queue: z.number().nonnegative(),
          priority: z.number().nonnegative(),
          wait: z.number().nonnegative(),
          hysteresis: z.number().nonnegative(),
          starvation_bonus: z.number().positive(),
          starvation_threshold_ms: z.number().int().positive(),
          max_emergency_hold_ms: z.number().int().positive(),
        })
        .partial()
        .optional(),
    })
    .refine((x) => x.max_green_ms >= x.min_green_ms, {
      message: "max_green_ms must be at least min_green_ms",
    })
    .refine(
      (x) =>
        !x.phase_groups ||
        (new Set([...x.phase_groups.NS, ...x.phase_groups.EW]).size === 4 &&
          DIRECTIONS.every(
            (d) =>
              x.phase_groups!.NS.includes(d) !== x.phase_groups!.EW.includes(d),
          )),
      { message: "phase_groups must partition all four directions" },
    );
  const p = schema.safeParse(req.body);
  if (!p.success)
    return reply.code(400).send(err("VALIDATION_ERROR", p.error.message));
  if (actors.has(p.data.id))
    return reply
      .code(409)
      .send(err("JUNCTION_EXISTS", "Junction id already exists"));
  const { phase_groups, ...config } = p.data;
  const s = createState({
    ...config,
    phaseGroups: phase_groups ?? {
      NS: ["NORTH", "SOUTH"],
      EW: ["EAST", "WEST"],
    },
  } as Config);
  const a = new JunctionActor(s, process.env.AUTO_ACK !== "false");
  actors.set(s.config.id, a);
  save(s);
  await a.run({ type: "RECOVER" });
  return reply.code(201).send(a.state);
});
app.post("/api/telemetry/events", async (req: any, reply) => {
  const schema = z
    .object({
      event_id: z.string().min(1),
      junction_id: z.string(),
      direction,
      vehicle_id: z.string(),
      vehicle_type: z.enum([
        "EMERGENCY",
        "TRUCK",
        "FORKLIFT",
        "EMPLOYEE_VEHICLE",
      ]),
      event_type: z.enum(["VEHICLE_ARRIVED", "VEHICLE_CLEARED"]),
      sequence_no: z.number().int().nonnegative(),
      timestamp: z.number().int().nonnegative().optional(),
    })
    .strict();
  const p = schema.safeParse(req.body);
  if (!p.success)
    return reply.code(400).send(err("VALIDATION_ERROR", p.error.message));
  const a = actor(p.data.junction_id);
  if (!a)
    return reply.code(404).send(err("JUNCTION_NOT_FOUND", "Unknown junction"));
  let duplicate = false;
  await a.run(
    {
      type: p.data.event_type === "VEHICLE_ARRIVED" ? "ARRIVE" : "CLEAR",
      eventId: p.data.event_id,
      vehicleId: p.data.vehicle_id,
      direction: p.data.direction,
      vehicleType: p.data.vehicle_type,
      sequence: p.data.sequence_no,
    },
    Date.now(),
    p.data.event_id,
    (value) => {
      duplicate = value;
    },
  );
  if (
    !duplicate &&
    p.data.event_type === "VEHICLE_ARRIVED" &&
    p.data.vehicle_type === "EMERGENCY"
  )
    await a.run({
      type: "EMERGENCY",
      vehicleId: p.data.vehicle_id,
      direction: p.data.direction,
    });
  return { status: duplicate ? "duplicate" : "accepted", state: a.state };
});
app.post("/api/junctions/:id/commands", async (req: any, reply) => {
  const a = actor(req.params.id);
  if (!a)
    return reply.code(404).send(err("JUNCTION_NOT_FOUND", "Unknown junction"));
  const schema = z.discriminatedUnion("type", [
    z.object({
      type: z.literal("MANUAL_GREEN_REQUEST"),
      direction,
      ttl_ms: z.number().int().positive().optional(),
      operator_id: z.string().optional(),
      command_id: z.string().min(1).optional(),
    }),
    z.object({
      type: z.literal("RETURN_TO_AUTOMATIC"),
      operator_id: z.string().optional(),
      command_id: z.string().min(1).optional(),
    }),
  ]);
  const p = schema.safeParse(req.body);
  if (!p.success)
    return reply.code(400).send(err("VALIDATION_ERROR", p.error.message));
  const cid = `command:${req.params.id}:${p.data.command_id ?? randomUUID()}`;
  if (
    cid &&
    db.prepare("SELECT 1 FROM processed_events WHERE event_id=?").get(cid)
  )
    return { status: "duplicate", state: a.state };
  const command = cid ? { commandId: cid, payload: p.data } : undefined;
  try {
    let duplicate = false;
    await a.run(
      p.data.type === "MANUAL_GREEN_REQUEST"
        ? {
            type: "MANUAL",
            direction: p.data.direction,
            ttl: p.data.ttl_ms ?? a.state.config.manual_override_ttl_ms,
            operatorId: p.data.operator_id,
          }
        : { type: "AUTO" },
      Date.now(),
      cid,
      (v) => {
        duplicate = v;
      },
      command,
    );
    return { status: duplicate ? "duplicate" : "accepted", state: a.state };
  } catch (e) {
    return reply
      .code(409)
      .send(err((e as Error).message, (e as Error).message));
  }
});
app.post("/api/controller/ack", async (req: any, reply) => {
  const p = z
    .object({
      junction_id: z.string(),
      command_id: z.string(),
      result: z.enum(["ACK", "NACK", "OFFLINE", "DELAYED_ACK"]),
      delay_ms: z.number().int().nonnegative().max(600000).optional(),
    })
    .safeParse(req.body);
  if (!p.success)
    return reply.code(400).send(err("VALIDATION_ERROR", p.error.message));
  const a = actor(p.data.junction_id);
  if (!a)
    return reply.code(404).send(err("JUNCTION_NOT_FOUND", "Unknown junction"));
  if (p.data.result === "DELAYED_ACK") {
    setTimeout(
      () =>
        void a
          .run({ type: "ACK", commandId: p.data.command_id, result: "ACK" })
          .catch((e) => app.log.error(e)),
      p.data.delay_ms ?? 1000,
    ).unref();
    return { status: "scheduled", state: a.state };
  }
  await a.run({
    type: "ACK",
    commandId: p.data.command_id,
    result: p.data.result,
  });
  return { status: "recorded", state: a.state };
});
app.get("/api/junctions/:id/history", async (req: any, reply) => {
  if (!actor(req.params.id))
    return reply.code(404).send(err("JUNCTION_NOT_FOUND", "Unknown junction"));
  const q = req.query as Record<string, string>;
  if (
    ["from", "to", "cursor", "limit"].some(
      (k) =>
        q[k] !== undefined &&
        (!Number.isSafeInteger(Number(q[k])) || Number(q[k]) < 0),
    )
  )
    return reply
      .code(400)
      .send(
        err(
          "VALIDATION_ERROR",
          "Numeric history filters must be nonnegative integers",
        ),
      );
  const where = ["junction_id=?"];
  const args: any[] = [req.params.id];
  if (q.event_type) {
    where.push("event_type=?");
    args.push(q.event_type);
  }
  if (q.direction) {
    const d = direction.safeParse(q.direction);
    if (!d.success)
      return reply
        .code(400)
        .send(err("VALIDATION_ERROR", "Invalid direction filter"));
    where.push("json_extract(payload,'$.direction')=?");
    args.push(d.data);
  }
  if (q.mode) {
    where.push("(mode_before=? OR mode_after=?)");
    args.push(q.mode, q.mode);
  }
  if (q.from) {
    where.push("ts>=?");
    args.push(Number(q.from));
  }
  if (q.to) {
    where.push("ts<=?");
    args.push(Number(q.to));
  }
  if (q.cursor) {
    where.push("id<?");
    args.push(Number(q.cursor));
  }
  const limit = Math.min(Math.max(Number(q.limit) || 100, 1), 500);
  args.push(limit);
  const rows = db
    .prepare(
      `SELECT id,ts,event_type,payload,mode_before,mode_after FROM audit_log WHERE ${where.join(" AND ")} ORDER BY id DESC LIMIT ?`,
    )
    .all(...args);
  return rows;
});
app.get("/api/junctions/:id/stream", async (req: any, reply) => {
  if (!actor(req.params.id))
    return reply.code(404).send(err("JUNCTION_NOT_FOUND", "Unknown junction"));
  reply.raw.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });
  const timer = setInterval(() => {
    const a = actor(req.params.id);
    if (a) reply.raw.write(`data: ${JSON.stringify(a.state)}\n\n`);
  }, 1000);
  req.raw.on("close", () => clearInterval(timer));
});
app.post("/api/junctions/:id/tick", async (req: any, reply) => {
  const a = actor(req.params.id);
  if (!a)
    return reply.code(404).send(err("JUNCTION_NOT_FOUND", "Unknown junction"));
  await a.run({ type: "TICK" });
  return a.state;
});
if (process.env.NODE_ENV !== "test") {
  const port = Number(process.env.PORT ?? 3000);
  await app.listen({ port, host: "0.0.0.0" });
  setInterval(() => {
    for (const a of actors.values())
      void a.run({ type: "TICK" }).catch((e) => app.log.error(e));
  }, 1000).unref();
}

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp } from "../src/http/app.js";

const dir = mkdtempSync(join(tmpdir(), "interlock-http-"));
const dbPath = join(dir, "http.sqlite");
let now = 1_765_000_000_000;
const clock = () => now;
let built: Awaited<ReturnType<typeof buildApp>>;
let app: Awaited<ReturnType<typeof buildApp>>["app"];

beforeAll(async () => {
  built = await buildApp({ dbPath, clock, tickMs: 0, seed: false, streamHeartbeatMs: 50 });
  app = built.app;
  await app.ready();
});
afterAll(async () => {
  await app.close();
  rmSync(dir, { recursive: true, force: true });
});

const post = (url: string, payload?: object) => app.inject({ method: "POST", url, payload });
const put = (url: string, payload: object) => app.inject({ method: "PUT", url, payload });
const get = (url: string) => app.inject({ method: "GET", url });
const state = async (id: string) => (await get(`/api/junctions/${id}`)).json();

let eventNo = 0;
const event = (junction: string, over: Record<string, unknown> = {}) => ({
  event_id: `evt-${++eventNo}`,
  junction_id: junction,
  event_type: "VEHICLE_ARRIVED",
  vehicle_id: `veh-${eventNo}`,
  vehicle_type: "TRUCK",
  direction: "EAST",
  sequence_no: 1,
  timestamp: now,
  ...over,
});

/** ACK whatever is pending, then let the all-red/yellow timer run out. */
async function ackAndTick(id: string, advance = 0) {
  const pending = (await state(id)).controller.pending_command;
  if (pending) await post("/api/controller/ack", { junction_id: id, command_id: pending.command_id, result: "ACK" });
  now += advance;
  await post(`/api/junctions/${id}/tick`);
}

/** New junctions start in fail-safe; walk one to a confirmed green. */
async function commission(id: string) {
  await ackAndTick(id, 2_000); // all-red confirmed and held
  await ackAndTick(id); // green confirmed
  const s = await state(id);
  expect(s.mode).toBe("AUTOMATIC");
  expect(s.stage).toBe("GREEN");
  return s;
}

async function createManualJunction(id: string, extra: object = {}) {
  const r = await post("/api/junctions", { id, name: id.toUpperCase(), controller: { mode: "MANUAL" }, ...extra });
  expect(r.statusCode).toBe(201);
  return r.json();
}

describe("validation and errors", () => {
  it("rejects malformed telemetry with 400 and unknown junctions with 404", async () => {
    expect((await get("/health")).statusCode).toBe(200);
    const bad = [
      { event_id: "x" },
      { ...event("nope"), timestamp: undefined },
      { ...event("nope"), direction: "UP" },
      { ...event("nope"), sequence_no: -1 },
      { ...event("nope"), vehicle_type: "BICYCLE" },
      { ...event("nope"), extra_field: true },
    ];
    for (const body of bad) {
      const r = await post("/api/telemetry/events", JSON.parse(JSON.stringify(body)));
      expect(r.statusCode).toBe(400);
      expect(r.json().error.code).toBe("VALIDATION_ERROR");
    }
    expect((await post("/api/telemetry/events", event("nope"))).statusCode).toBe(404);
    expect((await get("/api/junctions/nope")).json().error.code).toBe("JUNCTION_NOT_FOUND");
  });

  it("validates junction configuration against the safety floors", async () => {
    const cases: Array<[object, RegExp]> = [
      [{ id: "jx", name: "x" }, /id/],
      [{ id: "junction-x", name: "X", yellow_ms: 3000 }, /yellow_ms/],
      [{ id: "junction-x", name: "X", all_red_ms: 500 }, /all_red_ms/],
      [{ id: "junction-x", name: "X", min_green_ms: 20000, max_green_ms: 10000 }, /max_green_ms/],
      [{ id: "junction-x", name: "X", approaches: ["NORTH", "SOUTH"] }, /approaches/],
    ];
    for (const [body, field] of cases) {
      const r = await post("/api/junctions", body);
      expect(r.statusCode).toBe(400);
      expect(r.json().error.message).toMatch(field);
    }
  });
});

describe("junction lifecycle", () => {
  it("creates a T-junction, commissions it through all-red and rejects its missing approach", async () => {
    const created = await createManualJunction("junction-t", { approaches: ["NORTH", "EAST", "WEST"] });
    expect(created.mode).toBe("DEGRADED");
    expect(created.failsafe.reason).toBe("COMMISSIONING");
    expect(created.controller.pending_command.signals).toEqual({ NORTH: "RED", SOUTH: "RED", EAST: "RED", WEST: "RED" });
    expect((await post("/api/junctions", { id: "junction-t", name: "dup" })).statusCode).toBe(409);
    const s = await commission("junction-t");
    expect(s.desired_signals).toEqual({ NORTH: "GREEN", SOUTH: "RED", EAST: "RED", WEST: "RED" });
    expect(s.actual_signals).toEqual(s.desired_signals);
    const r = await post("/api/telemetry/events", event("junction-t", { direction: "SOUTH" }));
    expect(r.statusCode).toBe(422);
    expect(r.json().error.code).toBe("UNKNOWN_APPROACH");
  });
});

describe("telemetry", () => {
  beforeAll(async () => {
    await createManualJunction("junction-b");
    await commission("junction-b");
  });

  it("is idempotent by event_id and safe against out-of-order sequence numbers", async () => {
    const arrive = event("junction-b", { vehicle_id: "truck-1", sequence_no: 5 });
    expect((await post("/api/telemetry/events", arrive)).json()).toMatchObject({ status: "accepted", outcome: "APPLIED" });
    expect((await post("/api/telemetry/events", arrive)).json()).toMatchObject({ status: "duplicate", outcome: "APPLIED" });
    const staleClear = event("junction-b", { vehicle_id: "truck-1", event_type: "VEHICLE_CLEARED", sequence_no: 4 });
    expect((await post("/api/telemetry/events", staleClear)).json()).toMatchObject({ status: "ignored", outcome: "STALE" });
    expect((await state("junction-b")).queues.EAST).toBe(1);
    const iso = event("junction-b", { vehicle_id: "truck-1", event_type: "VEHICLE_CLEARED", sequence_no: 6, timestamp: "2026-12-06T10:00:00Z" });
    expect((await post("/api/telemetry/events", iso)).json().status).toBe("accepted");
    expect((await state("junction-b")).queues.EAST).toBe(0);
  });

  it("refuses with 422 an arrival that would move a waiting vehicle to another approach", async () => {
    const arrive = event("junction-b", { vehicle_id: "agv-9", direction: "NORTH", sequence_no: 1 });
    expect((await post("/api/telemetry/events", arrive)).statusCode).toBe(200);
    const before = await state("junction-b");
    const moved = await post("/api/telemetry/events", event("junction-b", { vehicle_id: "agv-9", direction: "SOUTH", sequence_no: 2 }));
    expect(moved.statusCode).toBe(422);
    expect(moved.json()).toMatchObject({ status: "rejected", outcome: "REJECTED", error: { code: "VEHICLE_CONFLICT" } });
    const after = await state("junction-b");
    expect(after.queues).toEqual(before.queues);
    expect(after.vehicles.find((v: { vehicle_id: string }) => v.vehicle_id === "agv-9")?.direction).toBe("NORTH");
    const clear = event("junction-b", { vehicle_id: "agv-9", event_type: "VEHICLE_CLEARED", direction: "NORTH", sequence_no: 3 });
    expect((await post("/api/telemetry/events", clear)).json().status).toBe("accepted");
  });

  it("accepts a batch and processes it in order", async () => {
    const batch = [
      event("junction-b", { vehicle_id: "f-1", vehicle_type: "FORKLIFT", direction: "NORTH", sequence_no: 1 }),
      event("junction-b", { vehicle_id: "f-1", vehicle_type: "FORKLIFT", direction: "NORTH", sequence_no: 2, event_type: "VEHICLE_CLEARED" }),
      event("nope"),
    ];
    const r = await post("/api/telemetry/events", batch);
    expect(r.statusCode).toBe(200);
    expect(r.json().results.map((x: { status: string }) => x.status)).toEqual(["accepted", "accepted", "rejected"]);
  });

  it("keeps exact counts under a burst of 50 concurrent requests", async () => {
    const before = await state("junction-b");
    const total = (q: Record<string, number>) => Object.values(q).reduce((a, b) => a + b, 0);
    const burst = Array.from({ length: 50 }, (_, i) =>
      post("/api/telemetry/events", event("junction-b", { direction: ["NORTH", "SOUTH", "EAST", "WEST"][i % 4], vehicle_type: "EMPLOYEE_VEHICLE" })),
    );
    const responses = await Promise.all(burst);
    expect(responses.every((r) => r.statusCode === 200)).toBe(true);
    const after = await state("junction-b");
    expect(total(after.queues)).toBe(total(before.queues) + 50);
    expect(after.vehicles).toHaveLength(total(after.queues));
  });
});

describe("operator commands and controller", () => {
  beforeAll(async () => {
    await createManualJunction("junction-c");
  });

  it("rejects manual control during fail-safe with 409 and records why", async () => {
    const r = await post("/api/junctions/junction-c/commands", { type: "MANUAL_GREEN_REQUEST", direction: "EAST", operator_id: "op-7" });
    expect(r.statusCode).toBe(409);
    expect(r.json().error.code).toBe("FAILSAFE_ACTIVE");
    const h = (await get("/api/junctions/junction-c/history?event_type=COMMAND_REJECTED")).json();
    expect(h.items[0].payload.operator_id).toBe("op-7");
  });

  it("accepts manual green, deduplicates by command_id and returns to automatic", async () => {
    await commission("junction-c");
    const body = { type: "MANUAL_GREEN_REQUEST", direction: "EAST", operator_id: "op-1", command_id: "cmd-1" };
    const first = await post("/api/junctions/junction-c/commands", body);
    expect(first.statusCode).toBe(202);
    expect(first.json().state.desired_signals.NORTH).toBe("YELLOW");
    expect(first.json().state.actual_signals.NORTH).toBe("GREEN"); // not confirmed yet
    const again = await post("/api/junctions/junction-c/commands", body);
    expect(again.json()).toMatchObject({ status: "duplicate", original: { outcome: "ACCEPTED" } });
    await ackAndTick("junction-c", 5_000);
    await ackAndTick("junction-c", 2_000);
    await ackAndTick("junction-c");
    const s = await state("junction-c");
    expect(s.mode).toBe("MANUAL");
    expect(s.actual_signals.EAST).toBe("GREEN");
    expect((await post("/api/junctions/junction-c/commands", { type: "RETURN_TO_AUTOMATIC" })).statusCode).toBe(202);
    expect((await post("/api/junctions/junction-c/commands", { type: "RETURN_TO_AUTOMATIC" })).json().status).toBe("noop");
  });

  it("fails safe on NACK, records a stale ACK and schedules a delayed ACK", async () => {
    await post("/api/junctions/junction-c/commands", { type: "MANUAL_GREEN_REQUEST", direction: "NORTH" });
    const pending = (await state("junction-c")).controller.pending_command.command_id;
    const nack = await post("/api/controller/ack", { junction_id: "junction-c", command_id: pending, result: "NACK" });
    expect(nack.json().state.mode).toBe("DEGRADED");
    expect(nack.json().state.desired_signals).toEqual({ NORTH: "RED", SOUTH: "RED", EAST: "RED", WEST: "RED" });
    const stale = await post("/api/controller/ack", { junction_id: "junction-c", command_id: pending, result: "ACK" });
    expect(stale.json().status).toBe("stale");
    const failsafeCmd = (await state("junction-c")).controller.pending_command.command_id;
    const delayed = await post("/api/controller/ack", { junction_id: "junction-c", command_id: failsafeCmd, result: "DELAYED_ACK", delay_ms: 20 });
    expect(delayed.statusCode).toBe(202);
    await new Promise((r) => setTimeout(r, 80));
    const recovered = await state("junction-c");
    expect(recovered.failsafe).toBeNull();
    expect(recovered.controller.status).toBe("ONLINE");
  });

  it("configures the simulated controller and lists its command log", async () => {
    expect((await put("/api/junctions/junction-c/controller", { mode: "SIDEWAYS" })).statusCode).toBe(400);
    const r = await put("/api/junctions/junction-c/controller", { mode: "MANUAL", latency_ms: 50 });
    expect(r.json().simulator).toEqual({ mode: "MANUAL", latency_ms: 50, delay_ms: 2500 });
    const c = (await get("/api/junctions/junction-c/controller")).json();
    expect(c.recent_commands.length).toBeGreaterThan(3);
    expect(c.recent_commands.map((x: { status: string }) => x.status)).toEqual(expect.arrayContaining(["ACKED", "NACKED"]));
  });
});

describe("audit history and stats", () => {
  it("filters by event type, direction and mode, and pages with a cursor", async () => {
    const id = "junction-b";
    const arrivals = (await get(`/api/junctions/${id}/history?event_type=VEHICLE_ARRIVED&direction=EAST&limit=500`)).json();
    expect(arrivals.items.length).toBeGreaterThan(0);
    expect(arrivals.items.every((x: { event_type: string; direction: string }) => x.event_type === "VEHICLE_ARRIVED" && x.direction === "EAST")).toBe(true);
    const multi = (await get(`/api/junctions/${id}/history?event_type=VEHICLE_ARRIVED,VEHICLE_CLEARED&limit=500`)).json();
    expect(new Set(multi.items.map((x: { event_type: string }) => x.event_type))).toEqual(new Set(["VEHICLE_ARRIVED", "VEHICLE_CLEARED"]));
    const degraded = (await get(`/api/junctions/${id}/history?mode=DEGRADED`)).json();
    expect(degraded.items.every((x: { mode_before: string; mode_after: string }) => [x.mode_before, x.mode_after].includes("DEGRADED"))).toBe(true);
    const page1 = (await get(`/api/junctions/${id}/history?limit=5`)).json();
    const page2 = (await get(`/api/junctions/${id}/history?limit=5&cursor=${page1.next_cursor}`)).json();
    expect(page2.items[0].id).toBeLessThan(page1.items[4].id);
    expect((await get(`/api/junctions/${id}/history?direction=UP`)).statusCode).toBe(400);
    expect((await get(`/api/junctions/${id}/history/facets`)).json().total).toBeGreaterThan(50);
    expect((await get(`/api/junctions/${id}/history/verify`)).json().valid).toBe(true);
  });

  it("reports throughput and controller statistics from the database", async () => {
    const s = (await get("/api/junctions/junction-b/stats")).json();
    expect(s.by_direction).toHaveLength(4);
    expect(s.by_direction.find((d: { direction: string }) => d.direction === "EAST").passed).toBeGreaterThanOrEqual(1);
    expect(s.controller_commands.length).toBeGreaterThan(0);
  });
});

describe("concurrent stress scenario", () => {
  it("truck + emergency + manual + duplicate + stale fired together leave a consistent, safe state", async () => {
    await createManualJunction("junction-s");
    await commission("junction-s");
    const truck = event("junction-s", { vehicle_id: "stress-truck", sequence_no: 2 });
    const responses = await Promise.all([
      post("/api/telemetry/events", truck),
      post("/api/telemetry/events", event("junction-s", { vehicle_id: "stress-amb", vehicle_type: "EMERGENCY", direction: "WEST" })),
      post("/api/junctions/junction-s/commands", { type: "MANUAL_GREEN_REQUEST", direction: "SOUTH", operator_id: "stress" }),
      post("/api/telemetry/events", truck),
      post("/api/telemetry/events", event("junction-s", { vehicle_id: "stress-truck", event_type: "VEHICLE_CLEARED", sequence_no: 1 })),
    ]);
    expect(responses.map((r) => r.statusCode).every((c) => [200, 202, 409].includes(c))).toBe(true);
    // the two copies of the truck event race; exactly one wins
    expect([responses[0].json().status, responses[3].json().status].sort()).toEqual(["accepted", "duplicate"]);
    const s = await state("junction-s");
    const ns = ["NORTH", "SOUTH"].some((d) => s.desired_signals[d] === "GREEN");
    const ew = ["EAST", "WEST"].some((d) => s.desired_signals[d] === "GREEN");
    expect(ns && ew).toBe(false);
    expect(s.mode).toBe("EMERGENCY");
    expect(s.queues.EAST).toBe(1);
    expect(s.queues.WEST).toBe(1);
  });
});

describe("live stream", () => {
  let address: string;
  beforeAll(async () => {
    address = await app.listen({ port: 0, host: "127.0.0.1" });
  });

  /** Opens a stream and returns a reader of whole SSE frames: { event, data }. */
  const open = async (id: string, signal: AbortSignal) => {
    const res = await fetch(`${address}/api/junctions/${id}/stream`, { signal, headers: { origin: "http://localhost:5173" } });
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    const frame = async () => {
      while (!buf.includes("\n\n")) buf += decoder.decode((await reader.read()).value, { stream: true });
      const end = buf.indexOf("\n\n");
      const text = buf.slice(0, end);
      buf = buf.slice(end + 2);
      const data = /^data: (.*)$/m.exec(text)?.[1];
      return { event: /^event: (.*)$/m.exec(text)?.[1], data: data === undefined ? undefined : JSON.parse(data) };
    };
    return { res, frame };
  };

  it("pushes the current state immediately and again on every change", async () => {
    const ctrl = new AbortController();
    const { res, frame } = await open("junction-b", ctrl.signal);
    expect(res.headers.get("content-type")).toMatch(/text\/event-stream/);
    expect(res.headers.get("access-control-allow-origin")).toBe("http://localhost:5173");
    const next = async () => {
      for (;;) {
        const f = await frame();
        if (f.event === "state") return f.data;
      }
    };
    const first = await next();
    expect(first.id).toBe("junction-b");
    await fetch(`${address}/api/telemetry/events`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(event("junction-b", { direction: "WEST" })),
    });
    const second = await next();
    expect(second.version).toBeGreaterThan(first.version);
    expect(second.queues.WEST).toBe(first.queues.WEST + 1);
    ctrl.abort();
  });

  it("sends a ping event the page can see, so a quiet stream can be told from a dead one", async () => {
    const ctrl = new AbortController();
    const { frame } = await open("junction-b", ctrl.signal);
    expect((await frame()).event).toBe("state");
    // SSE comments (": ...") are dropped by EventSource, so a heartbeat must be a named event with data.
    const ping = await frame();
    expect(ping).toEqual({ event: "ping", data: now });
    ctrl.abort();
  });
});

describe("CORS allowlist", () => {
  let locked: Awaited<ReturnType<typeof buildApp>>["app"];
  let address: string;
  beforeAll(async () => {
    const opts = { dbPath: join(dir, "cors.sqlite"), clock, tickMs: 0, seed: true, corsOrigins: ["https://console.example"] };
    locked = (await buildApp(opts)).app;
    address = await locked.listen({ port: 0, host: "127.0.0.1" });
  });
  afterAll(() => locked.close());

  it("answers CORS only for the listed console origin, on the live stream too", async () => {
    const read = (origin: string) => locked.inject({ method: "GET", url: "/api/junctions", headers: { origin } });
    expect((await read("https://console.example")).headers["access-control-allow-origin"]).toBe("https://console.example");
    expect((await read("https://other.example")).headers["access-control-allow-origin"]).toBeUndefined();
    const preflight = await locked.inject({
      method: "OPTIONS",
      url: "/api/telemetry/events",
      headers: { origin: "https://other.example", "access-control-request-method": "POST", "access-control-request-headers": "content-type" },
    });
    expect(preflight.headers["access-control-allow-origin"]).toBeUndefined();

    const stream = async (origin: string) => {
      const ctrl = new AbortController();
      const res = await fetch(`${address}/api/junctions/junction-a/stream`, { signal: ctrl.signal, headers: { origin } });
      ctrl.abort();
      return res.headers.get("access-control-allow-origin");
    };
    expect(await stream("https://console.example")).toBe("https://console.example");
    expect(await stream("https://other.example")).toBeNull();
  });
});

describe("restart", () => {
  it("reloads every junction from disk and forces each through all-red again", async () => {
    const before = await state("junction-b");
    await app.close();
    built = await buildApp({ dbPath, clock, tickMs: 0, seed: false, streamHeartbeatMs: 50 });
    app = built.app;
    const after = await state("junction-b");
    expect(after.mode).toBe("DEGRADED");
    expect(after.failsafe.reason).toBe("PROCESS_RESTART");
    expect(after.queues).toEqual(before.queues);
    expect(after.desired_signals).toEqual({ NORTH: "RED", SOUTH: "RED", EAST: "RED", WEST: "RED" });
    const h = (await get("/api/junctions/junction-b/history?event_type=RECOVERY_STARTED&limit=1")).json();
    expect(h.items[0].payload.reason).toBe("PROCESS_RESTART");
    expect((await get("/api/junctions")).json().map((j: { id: string }) => j.id)).toEqual(
      expect.arrayContaining(["junction-t", "junction-b", "junction-c", "junction-s"]),
    );
  });
});

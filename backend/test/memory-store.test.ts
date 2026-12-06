import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { createState, type SendSignals } from "../src/domain/engine.js";
import { openDatabase } from "../src/infra/database.js";
import { InterlockStore } from "../src/infra/store.js";
import { MemoryStore, type MemoryData } from "../src/infra/memory-store.js";
import { sha256Hex } from "../src/infra/sha256.js";
import { InterlockService } from "../src/application/service.js";
import { JunctionActor } from "../src/application/actor.js";
import { DEFAULT_PROFILE, VersionConflict, type ControllerPort, type StorePort } from "../src/application/ports.js";
import { createApi, dispatch } from "../src/http/api.js";

/*
 * The in-browser demo swaps SQLite for MemoryStore and Fastify for dispatch(). These tests hold the
 * two to the same contract: one scripted session through the API must produce identical responses,
 * byte for byte, including every audit hash.
 */

const nodeSha = (s: string) => createHash("sha256").update(s).digest("hex");

describe("sha256Hex", () => {
  it("matches node:crypto, across block boundaries and for non-ASCII text", () => {
    const inputs = ["", "abc", "Bay ✓ — 東京 🚦", "x".repeat(1_000)];
    for (let n = 50; n <= 130; n++) inputs.push("a".repeat(n)); // padding edges at 55/56 and 119/120 bytes
    for (const s of inputs) expect(sha256Hex(s), JSON.stringify(s.slice(0, 20))).toBe(nodeSha(s));
  });
});

/** One operator session: commissioning, traffic, duplicates, manual override, emergency, a NACK, reads. */
async function session(store: StorePort) {
  let now = 1_765_000_000_000;
  const clock = () => now;
  const service = new InterlockService(store, clock, (e) => {
    throw e;
  });
  await service.boot(false);
  const api = createApi({ service, store, clock });
  const log: Array<{ req: string; status: number; body: unknown }> = [];
  const call = async (method: string, url: string, body?: unknown) => {
    const r = await dispatch(api.routes, method, url, body);
    const copy = JSON.parse(JSON.stringify(r.body ?? null));
    log.push({ req: `${method} ${url}`, status: r.status, body: copy });
    return copy;
  };
  const J = "/api/junctions/bay-1";
  let seq = 0;
  const event = (type: string, vehicle: string, vehicle_type: string, direction: string, sequence_no: number) => ({
    event_id: `evt-${++seq}`,
    junction_id: "bay-1",
    event_type: type,
    vehicle_id: vehicle,
    vehicle_type,
    direction,
    sequence_no,
    timestamp: now,
  });
  /** Answer whatever the controller was sent, then let timers run. */
  const step = async (result: "ACK" | "NACK" = "ACK", advance = 0) => {
    const pending = (await call("GET", J)).controller.pending_command;
    if (pending) await call("POST", "/api/controller/ack", { junction_id: "bay-1", command_id: pending.command_id, result });
    now += advance;
    await call("POST", `${J}/tick`);
  };

  await call("POST", "/api/junctions", { id: "bay-1", name: "Bay 1", controller: { mode: "MANUAL" } });
  await call("POST", "/api/junctions", { id: "bay-1", name: "again" }); // 409
  await step("ACK", 2_000);
  await step();

  await call("POST", "/api/telemetry/events", event("VEHICLE_ARRIVED", "t-1", "TRUCK", "EAST", 1));
  await call("POST", "/api/telemetry/events", event("VEHICLE_ARRIVED", "f-1", "FORKLIFT", "NORTH", 1));
  await call("POST", "/api/telemetry/events", [
    event("VEHICLE_ARRIVED", "e-1", "EMPLOYEE_VEHICLE", "SOUTH", 1),
    event("VEHICLE_ARRIVED", "t-2", "TRUCK", "WEST", 1),
  ]);
  await call("POST", "/api/telemetry/events", { ...event("VEHICLE_ARRIVED", "t-1", "TRUCK", "EAST", 1), event_id: "evt-1" }); // duplicate
  now += 4_000;
  await call("POST", "/api/telemetry/events", event("VEHICLE_CLEARED", "f-1", "FORKLIFT", "NORTH", 2));
  await call("POST", "/api/telemetry/events", event("VEHICLE_CLEARED", "e-1", "EMPLOYEE_VEHICLE", "SOUTH", 2));
  await call("POST", "/api/telemetry/events", event("VEHICLE_ARRIVED", "e-1", "EMPLOYEE_VEHICLE", "SOUTH", 1)); // late

  const manual = { type: "MANUAL_GREEN_REQUEST", direction: "EAST", ttl_ms: 60_000, operator_id: "op", command_id: "m-1" };
  await call("POST", `${J}/commands`, manual);
  await call("POST", `${J}/commands`, manual); // duplicate
  for (let i = 0; i < 4; i++) await step("ACK", 6_000);
  await call("POST", "/api/telemetry/events", event("VEHICLE_CLEARED", "t-1", "TRUCK", "EAST", 2));
  await call("POST", `${J}/commands`, { type: "RETURN_TO_AUTOMATIC", operator_id: "op", command_id: "m-2" });
  for (let i = 0; i < 3; i++) await step("ACK", 6_000);

  await call("POST", "/api/telemetry/events", event("VEHICLE_ARRIVED", "amb-1", "EMERGENCY", "SOUTH", 1));
  await call("POST", `${J}/commands`, { type: "MANUAL_GREEN_REQUEST", direction: "WEST", command_id: "m-3" }); // 409
  for (let i = 0; i < 4; i++) await step("ACK", 6_000);
  now += 3_000;
  await call("POST", "/api/telemetry/events", event("VEHICLE_CLEARED", "amb-1", "EMERGENCY", "SOUTH", 2));
  await call("POST", "/api/telemetry/events", event("VEHICLE_CLEARED", "e-1", "EMPLOYEE_VEHICLE", "SOUTH", 4));

  for (let i = 0; i < 3; i++) await step("ACK", 6_000);
  await step("NACK", 1_000); // fail-safe
  for (let i = 0; i < 4; i++) await step("ACK", 11_000);

  await call("PUT", `${J}/controller`, { mode: "MANUAL", latency_ms: 120 });
  await call("GET", `${J}/controller`);
  await call("GET", "/api/junctions/missing"); // 404
  await call("POST", `${J}/commands`, { type: "MANUAL_GREEN_REQUEST", direction: "UP" }); // 400

  const page1 = await call("GET", `${J}/history?limit=7`);
  await call("GET", `${J}/history?limit=7&cursor=${page1.next_cursor}`);
  await call("GET", `${J}/history?event_type=CONTROLLER_ACK,CONTROLLER_NACK&limit=500`);
  await call("GET", `${J}/history?direction=SOUTH&mode=EMERGENCY`);
  await call("GET", `${J}/history?vehicle_id=t-1&from=1765000000000&to=1765000020000`);
  await call("GET", `${J}/history/facets`);
  await call("GET", `${J}/history/verify`);
  await call("GET", `${J}/stats`);
  await call("GET", "/api/junctions");

  service.close();
  api.close();
  return { log, routes: api.routes, now: () => now };
}

describe("MemoryStore against the SQLite store", () => {
  it("gives the same API responses, audit hashes included, for the same session", async () => {
    const sqlite = await session(new InterlockStore(openDatabase(":memory:")));
    const memory = await session(new MemoryStore({ hash: sha256Hex }));
    expect(memory.log.length).toBe(sqlite.log.length);
    for (let i = 0; i < sqlite.log.length; i++) expect(memory.log[i], `call ${i}: ${sqlite.log[i].req}`).toEqual(sqlite.log[i]);

    // and the session exercised what it claims to
    const byReq = (prefix: string) => sqlite.log.filter((l) => l.req.startsWith(prefix));
    const statuses = new Set(sqlite.log.map((l) => l.status));
    for (const s of [200, 201, 202, 400, 404, 409]) expect(statuses).toContain(s);
    const verify = byReq("GET /api/junctions/bay-1/history/verify")[0].body as { valid: boolean; checked: number };
    expect(verify.valid).toBe(true);
    expect(verify.checked).toBeGreaterThan(40);
    const facets = byReq("GET /api/junctions/bay-1/history/facets")[0].body as { event_types: Array<{ event_type: string }> };
    const types = facets.event_types.map((f) => f.event_type);
    for (const t of ["FAILSAFE_ENTERED", "EMERGENCY_PREEMPTION_STARTED", "MANUAL_OVERRIDE_ACCEPTED", "CONTROLLER_NACK", "VEHICLE_CLEARED"])
      expect(types).toContain(t);
    const stats = byReq("GET /api/junctions/bay-1/stats")[0].body as { by_direction: Array<{ passed: number }> };
    expect(stats.by_direction.reduce((a, d) => a + d.passed, 0)).toBeGreaterThan(0);
  });

  it("numbers audit rows 1..n, as SQLite does", async () => {
    const store = new MemoryStore({ hash: sha256Hex });
    await session(store);
    const ids = store.toJSON().audit.map((r) => r.id);
    expect(ids).toEqual(ids.map((_, i) => i + 1));
  });
});

describe("MemoryStore persistence and integrity", () => {
  const saved = async () => {
    const store = new MemoryStore({ hash: sha256Hex });
    const { now } = await session(store);
    return { store, data: JSON.parse(JSON.stringify(store.toJSON())) as MemoryData, now };
  };

  it("restores from its saved JSON and recovers through all-red, like a server restart", async () => {
    const { store, data, now } = await saved();
    const restored = new MemoryStore({ hash: sha256Hex, data });
    expect(restored.loadJunctions()).toEqual(store.loadJunctions());
    expect(restored.history("bay-1", { limit: 500 })).toEqual(store.history("bay-1", { limit: 500 }));

    const service = new InterlockService(restored, () => now() + 60_000);
    await service.boot(false);
    const s = service.actor("bay-1").state;
    expect(s.mode).toBe("DEGRADED");
    expect(s.desired).toEqual({ NORTH: "RED", SOUTH: "RED", EAST: "RED", WEST: "RED" });
    const recent = restored.history("bay-1", { limit: 3 }).items.map((r) => r.event_type);
    expect(recent).toContain("RECOVERY_STARTED");
    expect(restored.verifyAudit("bay-1").valid).toBe(true);
    const ids = restored.toJSON().audit.map((r) => r.id);
    expect(ids).toEqual(ids.map((_, i) => i + 1));
    service.close();
  });

  it("ignores a save in another format instead of half-loading it", () => {
    for (const data of [null, "x", { format: 1, audit: [] }, { format: 2, audit: [] }]) {
      const s = new MemoryStore({ hash: sha256Hex, data });
      expect(s.loadJunctions()).toEqual([]);
    }
  });

  it("detects an edited, removed or re-hashed audit row", async () => {
    const { data } = await saved();
    const check = (edit: (d: MemoryData) => void) => {
      const copy = structuredClone(data);
      edit(copy);
      return new MemoryStore({ hash: sha256Hex, data: copy }).verifyAudit("bay-1");
    };
    expect(check(() => {})).toMatchObject({ valid: true });

    const edited = check((d) => (d.audit[10].payload = "{}"));
    expect(edited).toMatchObject({ valid: false, first_invalid_id: data.audit[10].id });

    const removed = check((d) => d.audit.splice(10, 1));
    expect(removed).toMatchObject({ valid: false, first_invalid_id: data.audit[11].id });

    // recomputing the edited row's own hash is not enough: the next row still points at the old one
    const rehashed = check((d) => {
      const r = d.audit[10];
      r.payload = "{}";
      r.hash = sha256Hex(r.hash);
    });
    expect(rehashed.valid).toBe(false);
  });
});

describe("MemoryStore commit is all-or-nothing", () => {
  class Recorder implements ControllerPort {
    sent: SendSignals[] = [];
    dispatch(_j: string, c: SendSignals) {
      this.sent.push(c);
    }
    close() {}
  }
  const arrival = (i: number, eventId = `evt-${i}`) =>
    [
      { type: "VEHICLE_ARRIVED" as const, vehicleId: `v-${i}`, vehicleType: "TRUCK" as const, direction: "EAST" as const, sequence: 1 },
      {
        telemetry: {
          eventId,
          eventType: "VEHICLE_ARRIVED" as const,
          vehicleId: `v-${i}`,
          vehicleType: "TRUCK" as const,
          direction: "EAST" as const,
          sequence: 1,
          eventTs: 0,
        },
      },
    ] as const;

  it("writes nothing for a stale writer or a reused idempotency key", async () => {
    const store = new MemoryStore({ hash: sha256Hex });
    const state = createState({ id: "bay-1", name: "Bay 1" });
    store.createJunction(state, DEFAULT_PROFILE, 1_000);
    const a = new JunctionActor(state, store, new Recorder(), () => 1_000);
    const b = new JunctionActor(structuredClone(state), store, new Recorder(), () => 1_000);

    await a.submit(...arrival(1));
    const before = JSON.stringify(store.toJSON());
    await expect(b.submit(...arrival(2))).rejects.toBeInstanceOf(VersionConflict);
    expect(JSON.stringify(store.toJSON())).toBe(before);

    const again = await a.submit(...arrival(1));
    expect(again.status).toBe("duplicate");
    expect(JSON.stringify(store.toJSON())).toBe(before);

    // the loser reloaded the winner's state and can carry on
    expect((await b.submit(...arrival(2))).status).toBe("processed");
    expect(store.verifyAudit("bay-1").valid).toBe(true);
  });
});

describe("dispatch", () => {
  it("routes like the HTTP server: params decoded, unknown routes 404, bad ids 400", async () => {
    const { routes } = await session(new MemoryStore({ hash: sha256Hex }));
    const r = (method: string, url: string) => dispatch(routes, method, url, undefined);
    expect((await r("GET", "/api/junctions/bay%2D1")).status).toBe(200);
    expect(await r("GET", "/api/nope")).toMatchObject({ status: 404, body: { error: { code: "ROUTE_NOT_FOUND" } } });
    expect((await r("DELETE", "/api/junctions/bay-1")).status).toBe(404);
    expect((await r("GET", "/api/junctions/%E0%A4%A")).status).toBe(404);
    expect(await r("GET", `/api/junctions/${"x".repeat(65)}`)).toMatchObject({ status: 400, body: { error: { code: "VALIDATION_ERROR" } } });
    expect(await r("GET", "/api/junctions/bay-1/history?limit=0")).toMatchObject({ status: 400 });
    expect(await r("GET", "/api/junctions/bay-1/history?bogus=1")).toMatchObject({ status: 400 });
  });
});

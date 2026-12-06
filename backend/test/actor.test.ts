import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createState, type SendSignals, DIRECTIONS } from "../src/domain/engine.js";
import { openDatabase, type Db } from "../src/infra/database.js";
import { InterlockStore, VersionConflict } from "../src/infra/store.js";
import { JunctionActor } from "../src/application/actor.js";
import { DEFAULT_PROFILE, type ControllerPort } from "../src/application/ports.js";

const dir = mkdtempSync(join(tmpdir(), "interlock-actor-"));
const dbs: Db[] = [];
afterAll(() => {
  for (const db of dbs) if (db.isOpen) db.close();
  rmSync(dir, { recursive: true, force: true });
});

const config = {
  id: "bay-1",
  name: "Bay 1",
  yellow_ms: 100,
  all_red_ms: 50,
  min_green_ms: 100,
  max_green_ms: 1000,
  manual_override_ttl_ms: 5000,
};

/** Controller double: records what it was asked to send and checks it was persisted first. */
class RecordingController implements ControllerPort {
  sent: SendSignals[] = [];
  persistedBeforeDispatch = true;
  constructor(private store?: InterlockStore) {}
  dispatch(_j: string, c: SendSignals) {
    if (this.store) {
      const row = this.store.db.prepare("SELECT status FROM controller_commands WHERE command_id = ?").get(c.commandId);
      if (!row) this.persistedBeforeDispatch = false;
    }
    this.sent.push(c);
  }
  close() {}
}

let file = 0;
function fresh() {
  const path = join(dir, `db-${++file}.sqlite`);
  const db = openDatabase(path);
  dbs.push(db);
  const store = new InterlockStore(db);
  const plc = new RecordingController(store);
  let now = 1_000;
  const clock = () => now;
  const state = createState(config);
  store.createJunction(state, DEFAULT_PROFILE, now);
  const actor = new JunctionActor(state, store, plc, clock);
  return { path, db, store, plc, actor, tick: (ms: number) => (now += ms) };
}

const arrival = (i: number) => ({
  input: {
    type: "VEHICLE_ARRIVED" as const,
    vehicleId: `v-${i}`,
    vehicleType: "TRUCK" as const,
    direction: DIRECTIONS[i % 4],
    sequence: 1,
  },
  meta: {
    telemetry: {
      eventId: `evt-${i}`,
      eventType: "VEHICLE_ARRIVED" as const,
      vehicleId: `v-${i}`,
      vehicleType: "TRUCK" as const,
      direction: DIRECTIONS[i % 4],
      sequence: 1,
      eventTs: 0,
    },
  },
});

const count = (db: Db, sql: string, ...args: string[]) => Number((db.prepare(sql).get(...args) as { n: number }).n);

describe("junction actor + SQLite store", () => {
  let t: ReturnType<typeof fresh>;
  beforeEach(() => {
    t = fresh();
  });

  it("serializes 50 concurrent events and applies each exactly once", async () => {
    const results = await Promise.all(Array.from({ length: 50 }, (_, i) => t.actor.submit(arrival(i).input, arrival(i).meta)));
    expect(results.every((r) => r.status === "processed")).toBe(true);
    expect(Object.values(t.actor.state.queues).reduce((a, b) => a + b, 0)).toBe(50);
    expect(t.actor.state.version).toBe(50);
    expect(count(t.db, "SELECT COUNT(*) AS n FROM vehicles_present")).toBe(50);
    expect(count(t.db, "SELECT COUNT(*) AS n FROM telemetry_events")).toBe(50);
    const row = t.db.prepare("SELECT queue_north + queue_south + queue_east + queue_west AS n, version FROM junction_state").get() as { n: number; version: number };
    expect(row).toEqual({ n: 50, version: 50 });
  });

  it("deduplicates the same event_id delivered ten times at once", async () => {
    const e = arrival(7);
    const results = await Promise.all(Array.from({ length: 10 }, () => t.actor.submit(e.input, e.meta)));
    expect(results.filter((r) => r.status === "processed")).toHaveLength(1);
    expect(results.filter((r) => r.status === "duplicate")).toHaveLength(9);
    expect(t.actor.state.queues.WEST).toBe(1);
    expect(count(t.db, "SELECT COUNT(*) AS n FROM audit_log WHERE event_type = 'VEHICLE_ARRIVED'")).toBe(1);
  });

  it("deduplicates an operator command by command_id and remembers a rejection", async () => {
    const cmd = { commandId: "op-1", type: "MANUAL_GREEN_REQUEST" as const, direction: "EAST" as const, ttlMs: null, operatorId: "op" };
    const first = await t.actor.submit({ type: "MANUAL_GREEN_REQUEST", direction: "EAST" }, { command: cmd });
    expect(first.status === "processed" && first.decision.outcome).toBe("REJECTED"); // still commissioning
    const again = await t.actor.submit({ type: "MANUAL_GREEN_REQUEST", direction: "EAST" }, { command: cmd });
    expect(again.status).toBe("duplicate");
    expect(again.status === "duplicate" && again.original).toEqual({ outcome: "REJECTED", reason: "FAILSAFE_ACTIVE" });
  });

  it("persists every controller command before dispatching it", async () => {
    await t.actor.submit({ type: "RECOVER" });
    expect(t.plc.sent).toHaveLength(1);
    expect(t.plc.persistedBeforeDispatch).toBe(true);
    const cmd = t.plc.sent[0].commandId;
    t.tick(20);
    await t.actor.submit({ type: "CONTROLLER_RESPONSE", commandId: cmd, result: "ACK" });
    const row = t.db.prepare("SELECT status, resolved_at - sent_at AS latency FROM controller_commands WHERE command_id = ?").get(cmd);
    expect(row).toEqual({ status: "ACKED", latency: 20 });
  });

  it("keeps the audit log append-only and tamper-evident", async () => {
    await t.actor.submit({ type: "RECOVER" });
    await t.actor.submit(arrival(1).input, arrival(1).meta);
    expect(t.store.verifyAudit("bay-1")).toMatchObject({ valid: true });
    expect(() => t.db.prepare("UPDATE audit_log SET event_type = 'X'").run()).toThrow(/append-only/);
    expect(() => t.db.prepare("DELETE FROM audit_log").run()).toThrow(/append-only/);
    // Someone with file access drops the trigger and edits a row: the hash chain catches it.
    t.db.exec("DROP TRIGGER audit_log_no_update");
    t.db.prepare("UPDATE audit_log SET payload = '{}' WHERE event_type = 'VEHICLE_ARRIVED'").run();
    const check = t.store.verifyAudit("bay-1");
    expect(check.valid).toBe(false);
    expect(check.first_invalid_id).toBeGreaterThan(0);
  });

  it("enforces queue >= 0 in the schema itself", () => {
    expect(() => t.db.prepare("UPDATE junction_state SET queue_east = -1").run()).toThrow(/CHECK/);
  });

  it("rejects a stale writer with an optimistic version conflict", async () => {
    const other = new JunctionActor(structuredClone(t.actor.state), t.store, new RecordingController(), () => 2_000);
    await t.actor.submit(arrival(1).input, arrival(1).meta);
    await expect(other.submit(arrival(2).input, arrival(2).meta)).rejects.toBeInstanceOf(VersionConflict);
    // the loser reloads the winner's state and can carry on
    expect(other.state.version).toBe(1);
    const retry = await other.submit(arrival(2).input, arrival(2).meta);
    expect(retry.status).toBe("processed");
  });

  it("recovers a junction killed mid-transition through confirmed all-red", async () => {
    // commission and bring it to green
    await t.actor.submit({ type: "RECOVER" });
    await t.actor.submit({ type: "CONTROLLER_RESPONSE", commandId: t.plc.sent.at(-1)!.commandId, result: "ACK" });
    t.tick(60);
    await t.actor.submit({ type: "TICK" });
    await t.actor.submit({ type: "CONTROLLER_RESPONSE", commandId: t.plc.sent.at(-1)!.commandId, result: "ACK" });
    await t.actor.submit(arrival(3).input, arrival(3).meta);
    await t.actor.submit(
      { type: "MANUAL_GREEN_REQUEST", direction: "EAST", operatorId: "op" },
      { command: { commandId: "m1", type: "MANUAL_GREEN_REQUEST", direction: "EAST", ttlMs: null, operatorId: "op" } },
    );
    expect(t.actor.state.stage).toBe("YELLOW");
    const inFlight = t.plc.sent.at(-1)!.commandId;

    // "kill" the process: drop the actor and reopen the file from scratch
    t.db.close();
    const db2 = openDatabase(t.path);
    dbs.push(db2);
    const store2 = new InterlockStore(db2);
    const [restored] = store2.loadJunctions();
    expect(restored.stage).toBe("YELLOW");
    expect(restored.queues.SOUTH + restored.queues.NORTH + restored.queues.EAST + restored.queues.WEST).toBe(1);

    const plc2 = new RecordingController(store2);
    const actor2 = new JunctionActor(restored, store2, plc2, () => 5_000);
    await actor2.submit({ type: "RECOVER" });
    expect(actor2.state.mode).toBe("DEGRADED");
    expect(actor2.state.desired).toEqual({ NORTH: "RED", SOUTH: "RED", EAST: "RED", WEST: "RED" });
    expect((db2.prepare("SELECT status FROM controller_commands WHERE command_id = ?").get(inFlight) as { status: string }).status).toBe("ABANDONED");

    await actor2.submit({ type: "CONTROLLER_RESPONSE", commandId: plc2.sent[0].commandId, result: "ACK" });
    expect(actor2.state.mode).toBe("MANUAL"); // unexpired override survives the restart
    expect(actor2.state.nextPhase).toBe("EW");
    expect(store2.verifyAudit("bay-1").valid).toBe(true);
  });
});

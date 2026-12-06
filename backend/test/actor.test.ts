import { afterAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "factory-actor-"));
process.env.DB_PATH = join(dir, "actor.sqlite");
const [{ JunctionActor }, { createState }, { db, loadAll }] = await Promise.all(
  [
    import("../src/application/actor.js"),
    import("../src/domain/engine.js"),
    import("../src/infra/database.js"),
  ],
);
const config = {
  id: "actor-test",
  name: "Actor Test",
  yellow_ms: 100,
  all_red_ms: 50,
  min_green_ms: 100,
  max_green_ms: 1000,
  manual_override_ttl_ms: 500,
};
const actor = new JunctionActor(createState(config), false);

afterAll(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("junction actor persistence", () => {
  it("serializes concurrent events and deduplicates them atomically", async () => {
    const events = Array.from({ length: 50 }, (_, i) =>
      actor.run(
        {
          type: "ARRIVE",
          eventId: `evt-${i}`,
          vehicleId: `vehicle-${i}`,
          direction: (["NORTH", "SOUTH", "EAST", "WEST"] as const)[i % 4],
          vehicleType: "TRUCK",
          sequence: 1,
        },
        Date.now(),
        `evt-${i}`,
      ),
    );
    await Promise.all(events);
    expect(Object.values(actor.state.queues).reduce((a, b) => a + b, 0)).toBe(
      50,
    );
    expect(actor.state.version).toBe(50);
    let duplicate = false;
    await Promise.all(
      Array.from({ length: 10 }, () =>
        actor.run(
          {
            type: "ARRIVE",
            eventId: "evt-0",
            vehicleId: "vehicle-0",
            direction: "NORTH",
            vehicleType: "TRUCK",
            sequence: 1,
          },
          Date.now(),
          "evt-0",
          (value) => {
            duplicate ||= value;
          },
        ),
      ),
    );
    expect(duplicate).toBe(true);
    expect(Object.values(actor.state.queues).reduce((a, b) => a + b, 0)).toBe(
      50,
    );
    expect(
      (db.prepare("SELECT COUNT(*) AS n FROM audit_log").get() as { n: number })
        .n,
    ).toBe(50);
    expect(
      (
        db.prepare("SELECT COUNT(*) AS n FROM vehicles_present").get() as {
          n: number;
        }
      ).n,
    ).toBe(50);
  });

  it("rejects audit mutations and recovers persisted state through all-red ACK", async () => {
    const auditId = (
      db.prepare("SELECT id FROM audit_log LIMIT 1").get() as { id: number }
    ).id;
    expect(() =>
      db
        .prepare("UPDATE audit_log SET event_type=? WHERE id=?")
        .run("tampered", auditId),
    ).toThrow();
    const midTransition = await actor.run({
      type: "MANUAL",
      direction: "EAST",
      ttl: 1000,
    });
    expect(midTransition.stage).toBe("YELLOW");
    const recovered = new JunctionActor(loadAll()[0], false);
    const boot = await recovered.run({ type: "RECOVER" });
    expect(boot.mode).toBe("DEGRADED");
    expect(boot.desired.NORTH).toBe("RED");
    expect(boot.stage).toBe("ALL_RED");
    const command = boot.pendingCommand!;
    const ack = await recovered.run({
      type: "ACK",
      commandId: command,
      result: "ACK",
    });
    expect(ack.mode).toBe("MANUAL");
    expect(ack.actual.NORTH).toBe("RED");
    expect(ack.stage).toBe("ALL_RED");
  });
});

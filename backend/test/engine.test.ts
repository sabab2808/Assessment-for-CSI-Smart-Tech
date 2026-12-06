import { describe, it, expect } from "vitest";
import { createState, decide, type Config } from "../src/domain/engine.js";
const cfg: Config = {
  id: "j",
  name: "Demo",
  yellow_ms: 100,
  all_red_ms: 50,
  min_green_ms: 200,
  max_green_ms: 1000,
  manual_override_ttl_ms: 500,
};
describe("junction safety reducer", () => {
  it("rejects manual control in degraded mode", () => {
    let s = createState(cfg);
    s.mode = "DEGRADED";
    expect(() =>
      decide(s, { type: "MANUAL", direction: "EAST", ttl: 100 }, 0),
    ).toThrow("COMMAND_NOT_ALLOWED");
  });
  it("keeps conflicting phases from green while changing phase", () => {
    let s = createState(cfg);
    s = decide(s, { type: "MANUAL", direction: "EAST", ttl: 300 }, 1).state;
    expect(s.desired.EAST).toBe("RED");
    expect(s.desired.NORTH).toBe("YELLOW");
    expect(() => {
      if (s.desired.NORTH === "GREEN" && s.desired.EAST === "GREEN")
        throw Error();
    }).not.toThrow();
  });
  it("uses each junction's configured phase groups", () => {
    const custom = createState({
      ...cfg,
      phaseGroups: { NS: ["NORTH", "EAST"], EW: ["SOUTH", "WEST"] },
    });
    expect(custom.desired.NORTH).toBe("GREEN");
    expect(custom.desired.EAST).toBe("GREEN");
    expect(custom.desired.SOUTH).toBe("RED");
    expect(() => decide(custom, { type: "TICK" }, 1)).not.toThrow();
  });
  it("requires ACK and yellow/all-red timing before green", () => {
    let s = createState(cfg);
    const a = decide(s, { type: "MANUAL", direction: "EAST", ttl: 300 }, 10);
    s = a.state;
    const yellow = decide(
      s,
      { type: "ACK", commandId: a.effects[0].commandId, result: "ACK" },
      20,
    );
    s = yellow.state;
    expect(s.stage).toBe("YELLOW");
    expect(s.actual.NORTH).toBe("YELLOW");
    expect(s.deadline).toBe(120);
    const red = decide(s, { type: "TICK" }, 121);
    s = red.state;
    expect(s.stage).toBe("ALL_RED");
    const ack = decide(
      s,
      { type: "ACK", commandId: red.effects[0].commandId, result: "ACK" },
      130,
    );
    s = ack.state;
    expect(s.deadline).toBe(180);
    expect(s.active).toBe("NS");
    const green = decide(s, { type: "TICK" }, 181);
    expect(green.state.active).toBe("EW");
    expect(green.state.desired.EAST).toBe("GREEN");
  });
  it("audits latest-wins manual requests without interrupting clearance", () => {
    let s = createState(cfg);
    s = decide(
      s,
      { type: "MANUAL", direction: "EAST", ttl: 500, operatorId: "one" },
      1,
    ).state;
    s = decide(
      s,
      { type: "MANUAL", direction: "NORTH", ttl: 500, operatorId: "two" },
      2,
    ).state;
    expect(s.stage).toBe("YELLOW");
    expect(s.pending).toBe("NS");
    expect(s.audit.some((a) => a.type === "SUPERSEDED")).toBe(true);
  });
  it("deduplicates events and prevents negative queues", () => {
    let s = createState(cfg);
    s = decide(
      s,
      {
        type: "ARRIVE",
        eventId: "a",
        vehicleId: "v",
        direction: "EAST",
        sequence: 1,
      },
      1,
    ).state;
    expect(s.queues.EAST).toBe(1);
    s = decide(
      s,
      {
        type: "CLEAR",
        eventId: "c",
        vehicleId: "v",
        direction: "EAST",
        sequence: 2,
      },
      2,
    ).state;
    expect(s.queues.EAST).toBe(0);
    s = decide(
      s,
      {
        type: "ARRIVE",
        eventId: "a",
        vehicleId: "v",
        direction: "EAST",
        sequence: 1,
      },
      3,
    ).state;
    expect(s.queues.EAST).toBe(0);
  });
  it("keeps a clear-before-arrival tombstone to avoid phantom vehicles", () => {
    let s = createState(cfg);
    s = decide(
      s,
      { type: "CLEAR", eventId: "clear", vehicleId: "v", direction: "EAST" },
      1,
    ).state;
    s = decide(
      s,
      {
        type: "ARRIVE",
        eventId: "late-arrive",
        vehicleId: "v",
        direction: "EAST",
      },
      2,
    ).state;
    expect(s.queues.EAST).toBe(0);
    expect(s.vehicles.v).toBeUndefined();
    expect(Object.keys(s.tombstones)).toHaveLength(0);
  });
  it("degrades on controller NACK", () => {
    let s = createState(cfg);
    const a = decide(s, { type: "MANUAL", direction: "EAST", ttl: 300 }, 1);
    const b = decide(
      a.state,
      { type: "ACK", commandId: a.effects[0].commandId, result: "NACK" },
      2,
    );
    expect(b.state.mode).toBe("DEGRADED");
    expect(b.state.desired.NORTH).toBe("RED");
  });
  it("preempts through yellow and all-red for an emergency phase", () => {
    let s = createState(cfg);
    s = decide(
      s,
      { type: "EMERGENCY", vehicleId: "e1", direction: "WEST" },
      1,
    ).state;
    expect(s.mode).toBe("EMERGENCY");
    expect(s.stage).toBe("YELLOW");
    expect(s.desired.NORTH).toBe("YELLOW");
    expect(s.desired.WEST).toBe("RED");
  });
  it("starts emergency max-hold only after the emergency green is ACKed", () => {
    const c = {
      ...cfg,
      yellow_ms: 5,
      all_red_ms: 5,
      weights: { max_emergency_hold_ms: 10 },
    };
    let s = createState(c);
    let r = decide(
      s,
      { type: "EMERGENCY", vehicleId: "e1", direction: "EAST" },
      100,
    );
    s = r.state;
    expect(s.activeEmergency?.expires).toBeNull();
    s = decide(
      s,
      { type: "ACK", commandId: r.effects[0].commandId, result: "ACK" },
      101,
    ).state;
    r = decide(s, { type: "TICK" }, 107);
    s = decide(
      r.state,
      { type: "ACK", commandId: r.effects[0].commandId, result: "ACK" },
      108,
    ).state;
    r = decide(s, { type: "TICK" }, 114);
    s = decide(
      r.state,
      { type: "ACK", commandId: r.effects[0].commandId, result: "ACK" },
      115,
    ).state;
    expect(s.activeEmergency?.expires).toBe(125);
    s = decide(s, { type: "TICK" }, 124).state;
    expect(s.mode).toBe("EMERGENCY");
  });
  it("times out unacknowledged controller commands into fail-safe", () => {
    let s = createState({ ...cfg, ack_timeout_ms: 20 });
    s = decide(s, { type: "MANUAL", direction: "EAST", ttl: 300 }, 1).state;
    s = decide(s, { type: "TICK" }, 22).state;
    expect(s.mode).toBe("DEGRADED");
    expect(s.desired.NORTH).toBe("RED");
    expect(s.desired.EAST).toBe("RED");
  });
  it("uses queue pressure to select the competing phase deterministically", () => {
    const initial = createState(cfg);
    initial.vehicles.v = {
      direction: "EAST",
      type: "TRUCK",
      sequence: 1,
      arrivedAt: 0,
    };
    initial.queues.EAST = 1;
    initial.deadline = 100;
    const a = decide(initial, { type: "TICK" }, 201).state;
    const b = decide(initial, { type: "TICK" }, 201).state;
    expect(a.stage).toBe("YELLOW");
    expect(a.pending).toBe("EW");
    expect(a.desired).toEqual(b.desired);
  });
  it("recovers through confirmed all-red before resuming automatic", () => {
    let s = createState(cfg);
    const recovery = decide(s, { type: "RECOVER" }, 1);
    s = recovery.state;
    expect(s.mode).toBe("DEGRADED");
    expect(s.desired.NORTH).toBe("RED");
    s = decide(
      s,
      { type: "ACK", commandId: recovery.effects[0].commandId, result: "ACK" },
      10,
    ).state;
    expect(s.mode).toBe("AUTOMATIC");
    expect(s.deadline).toBe(60);
    s = decide(s, { type: "TICK" }, 59).state;
    expect(s.desired.NORTH).toBe("RED");
    s = decide(s, { type: "TICK" }, 61).state;
    expect(s.desired.NORTH).toBe("GREEN");
  });
  it("preserves safety invariants through a seeded mixed event sequence", () => {
    let s = createState(cfg),
      seed = 731;
    const rand = () => {
      seed = (seed * 48271) % 2147483647;
      return seed / 2147483647;
    };
    for (let i = 0; i < 400; i++) {
      const n = Math.floor(rand() * 4),
        d = (["NORTH", "SOUTH", "EAST", "WEST"] as const)[
          Math.floor(rand() * 4)
        ];
      let input: any;
      if (n === 0)
        input = {
          type: "ARRIVE",
          eventId: `e${i}`,
          vehicleId: `v${i}`,
          direction: d,
          vehicleType: "TRUCK",
        };
      else if (n === 1)
        input = {
          type: "CLEAR",
          eventId: `c${i}`,
          vehicleId: `v${Math.max(0, i - 2)}`,
          direction: d,
        };
      else if (n === 2) input = { type: "MANUAL", direction: d, ttl: 1000 };
      else input = { type: "TICK" };
      try {
        s = decide(s, input, i * 100).state;
      } catch {}
      if (s.desired.NORTH === "GREEN") expect(s.desired.EAST).not.toBe("GREEN");
      if (s.desired.SOUTH === "GREEN") expect(s.desired.WEST).not.toBe("GREEN");
      expect(Object.values(s.queues).every((q) => q >= 0)).toBe(true);
      if (s.stage === "ALL_RED")
        expect(Object.values(s.desired).every((x) => x === "RED")).toBe(true);
    }
  });
});

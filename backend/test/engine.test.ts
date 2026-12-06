import { describe, expect, it } from "vitest";
import {
  DIRECTIONS,
  SafetyViolation,
  createState,
  decide,
  hasConflictingGreens,
  phaseScore,
  type AuditEntry,
  type ConfigInput,
  type Decision,
  type Direction,
  type Input,
  type JunctionState,
  type VehicleType,
} from "../src/domain/engine.js";
import { assertSafe } from "../src/domain/safety.js";

const cfg: ConfigInput = {
  id: "j",
  name: "Test",
  yellow_ms: 100,
  all_red_ms: 50,
  min_green_ms: 200,
  max_green_ms: 1000,
  manual_override_ttl_ms: 500,
  ack_timeout_ms: 300,
  max_emergency_hold_ms: 1000,
};

/** Drives the reducer with a controllable controller. */
class Sim {
  s: JunctionState;
  t = 0;
  audit: AuditEntry[] = [];
  autoAck = true;
  last!: Decision;
  constructor(config: ConfigInput = cfg) {
    this.s = createState(config);
  }
  apply(input: Input, at = this.t): Decision {
    this.t = Math.max(this.t, at);
    const d = decide(this.s, input, this.t);
    this.s = d.state;
    this.audit.push(...d.audit);
    this.last = d;
    if (this.autoAck)
      for (const e of d.effects) this.ack(e.commandId);
    return d;
  }
  ack(commandId = this.s.controller.pending!.id, result: "ACK" | "NACK" | "OFFLINE" = "ACK") {
    return this.apply({ type: "CONTROLLER_RESPONSE", commandId, result });
  }
  advance(ms: number, step = 10) {
    const end = this.t + ms;
    while (this.t < end) {
      this.t = Math.min(this.t + step, end);
      this.apply({ type: "TICK" });
    }
  }
  boot() {
    this.apply({ type: "RECOVER" });
    this.advance(60);
    return this;
  }
  arrive(vehicleId: string, direction: Direction, vehicleType: VehicleType = "TRUCK", sequence = 1) {
    return this.apply({ type: "VEHICLE_ARRIVED", vehicleId, direction, vehicleType, sequence });
  }
  clear(vehicleId: string, direction: Direction, sequence = 2, vehicleType: VehicleType = "TRUCK") {
    return this.apply({ type: "VEHICLE_CLEARED", vehicleId, direction, vehicleType, sequence });
  }
  types() {
    return this.audit.map((a) => a.type);
  }
}

describe("commissioning and recovery", () => {
  it("starts a new junction in fail-safe all-red until the controller confirms", () => {
    const sim = new Sim();
    expect(sim.s.mode).toBe("DEGRADED");
    expect(Object.values(sim.s.desired).every((x) => x === "RED")).toBe(true);
    sim.autoAck = false;
    const boot = sim.apply({ type: "RECOVER" });
    expect(boot.effects).toHaveLength(1);
    expect(boot.effects[0].signals).toEqual({ NORTH: "RED", SOUTH: "RED", EAST: "RED", WEST: "RED" });
    sim.advance(500);
    expect(sim.s.mode).toBe("DEGRADED"); // no ACK -> stays all-red and retries
    expect(sim.types()).toContain("CONTROLLER_TIMEOUT");
  });

  it("goes green only after the all-red is confirmed and held for all_red_ms", () => {
    const sim = new Sim();
    sim.autoAck = false;
    sim.apply({ type: "RECOVER" }, 0);
    sim.ack(undefined, "ACK");
    expect(sim.s.mode).toBe("AUTOMATIC");
    expect(sim.s.stageEndsAt).toBe(50);
    sim.apply({ type: "TICK" }, 49);
    expect(sim.s.desired.NORTH).toBe("RED");
    sim.apply({ type: "TICK" }, 50);
    expect(sim.s.desired.NORTH).toBe("GREEN");
    expect(sim.s.actual.NORTH).toBe("RED"); // commanded, not yet confirmed
    sim.ack();
    expect(sim.s.actual.NORTH).toBe("GREEN");
    expect(sim.s.greenSince).toBe(50);
  });

  it("restarts mid-transition into confirmed all-red and keeps the manual override", () => {
    const sim = new Sim().boot();
    sim.autoAck = false;
    sim.apply({ type: "MANUAL_GREEN_REQUEST", direction: "EAST", operatorId: "op" });
    expect(sim.s.stage).toBe("YELLOW");
    const stalePending = sim.s.controller.pending!.id;
    const boot = sim.apply({ type: "RECOVER" });
    expect(boot.commandUpdates).toContainEqual({ commandId: stalePending, status: "ABANDONED" });
    expect(sim.s.mode).toBe("DEGRADED");
    expect(sim.s.stage).toBe("ALL_RED");
    sim.ack();
    expect(sim.s.mode).toBe("MANUAL");
    expect(sim.s.nextPhase).toBe("EW");
  });
});

describe("mandatory clearance sequence", () => {
  it("does not leave yellow until the controller confirms it", () => {
    const sim = new Sim().boot();
    sim.autoAck = false;
    sim.apply({ type: "MANUAL_GREEN_REQUEST", direction: "EAST" });
    expect(sim.s.stage).toBe("YELLOW");
    expect(sim.s.desired.NORTH).toBe("YELLOW");
    sim.advance(400); // nothing moves without the ACK...
    expect(sim.s.mode).toBe("DEGRADED"); // ...and the missing ACK trips the fail-safe
  });

  it("holds yellow and all-red for their full durations", () => {
    const sim = new Sim().boot();
    sim.autoAck = false;
    sim.apply({ type: "MANUAL_GREEN_REQUEST", direction: "EAST" });
    const yellowAckAt = sim.t + 5;
    sim.apply({ type: "CONTROLLER_RESPONSE", commandId: sim.s.controller.pending!.id, result: "ACK" }, yellowAckAt);
    sim.apply({ type: "TICK" }, yellowAckAt + 99);
    expect(sim.s.stage).toBe("YELLOW");
    sim.apply({ type: "TICK" }, yellowAckAt + 100);
    expect(sim.s.stage).toBe("ALL_RED");
    expect(sim.s.desired).toEqual({ NORTH: "RED", SOUTH: "RED", EAST: "RED", WEST: "RED" });
    sim.ack();
    const allRedAt = sim.t;
    sim.apply({ type: "TICK" }, allRedAt + 49);
    expect(sim.s.stage).toBe("ALL_RED");
    sim.apply({ type: "TICK" }, allRedAt + 50);
    expect(sim.s.stage).toBe("GREEN");
    expect(sim.s.activePhase).toBe("EW");
    expect(sim.s.desired.EAST).toBe("GREEN");
    expect(sim.s.desired.NORTH).toBe("RED");
  });

  it("refuses a direct green-to-green switch and keeps the last safe state", () => {
    const sim = new Sim().boot();
    const broken = structuredClone(sim.s);
    broken.desired.EAST = "GREEN"; // corrupted state: NS already green
    expect(() => decide(broken, { type: "TICK" }, sim.t + 1)).toThrow(SafetyViolation);
    const prev = sim.s;
    const next = structuredClone(prev);
    next.desired = { NORTH: "RED", SOUTH: "RED", EAST: "GREEN", WEST: "GREEN" };
    next.activePhase = "EW";
    expect(() => assertSafe(prev, next)).toThrow(/skips the clearance|GREEN_WITHOUT_ALL_RED|Phase may only change/);
  });
});

describe("controller supervision (desired vs actual)", () => {
  it("enters fail-safe on NACK and backs off instead of hammering a refusing controller", () => {
    const sim = new Sim().boot();
    sim.autoAck = false;
    sim.apply({ type: "MANUAL_GREEN_REQUEST", direction: "WEST" });
    sim.ack(undefined, "NACK");
    expect(sim.s.mode).toBe("DEGRADED");
    expect(sim.s.failsafe?.reason).toBe("CONTROLLER_NACK");
    expect(sim.s.desired).toEqual({ NORTH: "RED", SOUTH: "RED", EAST: "RED", WEST: "RED" });
    const failsafeCmd = sim.s.controller.pending!.id;
    const second = sim.ack(failsafeCmd, "NACK");
    expect(second.effects).toHaveLength(0); // no immediate resend
    expect(sim.s.failsafe?.retries).toBe(1);
    expect(sim.s.failsafe?.retryAt).toBe(sim.t + 300);
    sim.apply({ type: "TICK" }, sim.t + 299);
    expect(sim.s.controller.pending).toBeNull();
    const retry = sim.apply({ type: "TICK" }, sim.t + 1);
    expect(retry.effects[0].reason).toBe("FAILSAFE_RETRY");
    sim.ack();
    expect(sim.types()).toContain("FAILSAFE_CLEARED");
    expect(sim.s.mode).toBe("MANUAL"); // the operator's override has not expired, so it resumes
  });

  it("marks the controller OFFLINE and fails safe", () => {
    const sim = new Sim().boot();
    sim.autoAck = false;
    sim.apply({ type: "MANUAL_GREEN_REQUEST", direction: "EAST" });
    sim.ack(undefined, "OFFLINE");
    expect(sim.s.controller.status).toBe("OFFLINE");
    expect(sim.s.mode).toBe("DEGRADED");
  });

  it("detects a controller that ACKs but shows different lamps", () => {
    const sim = new Sim().boot();
    sim.autoAck = false;
    sim.apply({ type: "MANUAL_GREEN_REQUEST", direction: "EAST" });
    const stuck = { NORTH: "GREEN", SOUTH: "GREEN", EAST: "RED", WEST: "RED" } as const;
    sim.apply({ type: "CONTROLLER_RESPONSE", commandId: sim.s.controller.pending!.id, result: "ACK", reported: { ...stuck } });
    expect(sim.s.actual).toEqual(stuck);
    expect(sim.s.mode).toBe("DEGRADED");
    expect(sim.s.failsafe?.reason).toBe("SIGNAL_MISMATCH");
  });

  it("ignores and audits an ACK for a command that is no longer pending", () => {
    const sim = new Sim().boot();
    sim.autoAck = false;
    sim.apply({ type: "MANUAL_GREEN_REQUEST", direction: "EAST" });
    const old = sim.s.controller.pending!.id;
    sim.advance(310); // timeout
    const late = sim.ack(old);
    expect(late.outcome).toBe("STALE");
    expect(sim.types()).toContain("STALE_CONTROLLER_RESPONSE");
    expect(sim.s.mode).toBe("DEGRADED");
  });
});

describe("telemetry ingestion", () => {
  it("counts arrivals and clears without going below zero", () => {
    const sim = new Sim().boot();
    sim.arrive("v1", "EAST");
    sim.arrive("v2", "EAST");
    expect(sim.s.queues.EAST).toBe(2);
    sim.clear("v1", "EAST");
    sim.clear("v1", "EAST"); // same clear again
    expect(sim.last.outcome).toBe("STALE");
    sim.clear("ghost", "EAST", 5);
    expect(sim.s.queues.EAST).toBe(1);
    expect(Object.values(sim.s.queues).every((q) => q >= 0)).toBe(true);
  });

  it("handles out-of-order sequence numbers per vehicle", () => {
    const sim = new Sim().boot();
    sim.arrive("v", "NORTH", "FORKLIFT", 5);
    sim.clear("v", "NORTH", 3); // older than the arrival
    expect(sim.last.outcome).toBe("STALE");
    expect(sim.s.queues.NORTH).toBe(1);
    sim.clear("v", "NORTH", 6);
    expect(sim.s.queues.NORTH).toBe(0);
  });

  it("does not create a phantom vehicle when the clear overtakes the arrival", () => {
    const sim = new Sim().boot();
    sim.clear("v", "EAST", 2);
    expect(sim.last.outcome).toBe("CLEARED_BEFORE_ARRIVAL");
    sim.arrive("v", "EAST", "TRUCK", 1);
    expect(sim.last.outcome).toBe("STALE");
    expect(sim.s.queues.EAST).toBe(0);
    sim.arrive("v", "EAST", "TRUCK", 3); // the same vehicle's next trip
    expect(sim.s.queues.EAST).toBe(1);
  });

  it("refuses a newer arrival that puts a waiting vehicle on another approach or class", () => {
    const sim = new Sim().boot();
    sim.arrive("v", "EAST", "TRUCK", 1);
    const before = structuredClone(sim.s.vehicles);

    sim.arrive("v", "NORTH", "TRUCK", 2); // the clear for EAST was missed
    expect(sim.last.outcome).toBe("REJECTED");
    expect(sim.last.rejection?.code).toBe("VEHICLE_CONFLICT");
    expect(sim.s.vehicles.v.direction).toBe("EAST");
    expect(sim.s.queues).toMatchObject({ EAST: 1, NORTH: 0 });
    expect(sim.s.vehicles).toEqual(before); // nothing half-applied, not even the sequence number
    expect(sim.audit.at(-1)).toMatchObject({ type: "TELEMETRY_REJECTED", detail: { present_direction: "EAST", reported_direction: "NORTH" } });

    sim.arrive("v", "EAST", "EMERGENCY", 3); // same approach, different class: no silent preemption
    expect(sim.last.rejection?.code).toBe("VEHICLE_CONFLICT");
    expect(sim.s.mode).toBe("AUTOMATIC");

    sim.arrive("v", "EAST", "TRUCK", 4); // consistent repeat is still accepted as a refresh
    expect(sim.last.outcome).toBe("REPEATED_ARRIVAL");
    sim.clear("v", "EAST", 5);
    sim.arrive("v", "NORTH", "TRUCK", 6); // after the clear, the next trip is fine
    expect(sim.last.outcome).toBe("APPLIED");
    expect(sim.s.queues).toMatchObject({ EAST: 0, NORTH: 1 });
  });

  it("forgets departed vehicles after the retention window", () => {
    const sim = new Sim({ ...cfg, departed_retention_ms: 1000 }).boot();
    sim.arrive("v", "EAST");
    sim.clear("v", "EAST");
    expect(sim.s.departed.v).toBeDefined();
    sim.advance(1100, 100);
    expect(sim.s.departed.v).toBeUndefined();
  });

  it("rejects telemetry for an approach the junction does not have", () => {
    const sim = new Sim({ ...cfg, approaches: ["NORTH", "EAST", "WEST"] }).boot();
    sim.arrive("v", "SOUTH");
    expect(sim.last.outcome).toBe("REJECTED");
    expect(sim.last.rejection?.code).toBe("UNKNOWN_APPROACH");
    expect(sim.s.desired.SOUTH).toBe("RED");
  });

  it("an idle tick changes nothing and does not bump the version", () => {
    const sim = new Sim().boot();
    const v = sim.s.version;
    const d = decide(sim.s, { type: "TICK" }, sim.t + 1);
    expect(d.changed).toBe(false);
    expect(d.state.version).toBe(v);
  });
});

describe("scheduling", () => {
  it("scores phases with the documented formula", () => {
    const s = createState(cfg);
    s.vehicles = {
      a: { direction: "EAST", type: "TRUCK", sequence: 1, arrivedAt: 0 },
      b: { direction: "WEST", type: "FORKLIFT", sequence: 1, arrivedAt: 4000 },
    };
    const score = phaseScore(s, "EW", 10_000);
    // 2 vehicles * 10 + (30 + 20) * 1 + 10 s * 0.5
    expect(score.total).toBe(75);
    expect(score.terms).toEqual({ queue: 20, priority: 50, wait: 5, starvation: 0 });
  });

  it("switches to the waiting phase once min green is served and the current phase is empty", () => {
    const sim = new Sim().boot();
    sim.arrive("t1", "EAST");
    sim.advance(150);
    expect(sim.s.activePhase).toBe("NS"); // min green (200 ms) not served yet
    sim.advance(100);
    expect(sim.types()).toContain("PHASE_CHANGE_STARTED");
    sim.advance(200);
    expect(sim.s.activePhase).toBe("EW");
  });

  it("needs the challenger to beat the active phase by the hysteresis margin", () => {
    const sim = new Sim().boot();
    sim.arrive("n1", "NORTH", "EMPLOYEE_VEHICLE");
    sim.arrive("e1", "EAST", "EMPLOYEE_VEHICLE");
    sim.advance(300);
    expect(sim.s.activePhase).toBe("NS"); // equal pressure: stay
    sim.arrive("e2", "EAST", "TRUCK");
    sim.advance(200);
    expect(sim.audit.find((a) => a.type === "PHASE_CHANGE_STARTED")?.detail.reason).toBe("SCORE");
  });

  it("enforces max green when both phases have traffic", () => {
    const sim = new Sim({ ...cfg, weights: { hysteresis: 100_000 } }).boot();
    sim.arrive("n1", "NORTH");
    sim.arrive("e1", "EAST", "EMPLOYEE_VEHICLE");
    sim.advance(1000);
    expect(sim.audit.find((a) => a.type === "PHASE_CHANGE_STARTED")?.detail.reason).toBe("MAX_GREEN");
  });

  it("never switches toward an empty phase", () => {
    const sim = new Sim().boot();
    sim.arrive("n1", "NORTH");
    sim.advance(2000, 50);
    expect(sim.types()).not.toContain("PHASE_CHANGE_STARTED");
  });

  it("is deterministic for the same inputs", () => {
    const run = () => {
      const sim = new Sim().boot();
      sim.arrive("a", "EAST");
      sim.arrive("b", "NORTH", "FORKLIFT");
      sim.advance(900);
      return sim.s;
    };
    expect(run()).toEqual(run());
  });
});

describe("emergency preemption", () => {
  it("clears through yellow and all-red, then holds green for the emergency approach", () => {
    const sim = new Sim().boot();
    sim.arrive("amb", "WEST", "EMERGENCY");
    expect(sim.s.mode).toBe("EMERGENCY");
    expect(sim.s.stage).toBe("YELLOW");
    expect(sim.s.desired.NORTH).toBe("YELLOW");
    expect(sim.s.desired.WEST).toBe("RED");
    sim.advance(160);
    expect(sim.s.desired.WEST).toBe("GREEN");
    expect(sim.s.emergency.active?.holdUntil).toBe(sim.s.greenSince! + 1000);
    sim.clear("amb", "WEST");
    expect(sim.s.mode).toBe("AUTOMATIC");
  });

  it("holds an approach that is already green without a transition", () => {
    const sim = new Sim().boot();
    const d = sim.arrive("amb", "NORTH", "EMERGENCY");
    expect(d.effects).toHaveLength(0);
    expect(sim.s.mode).toBe("EMERGENCY");
    expect(sim.s.emergency.active?.holdUntil).not.toBeNull();
  });

  it("queues a second emergency FIFO and serves it after the first clears", () => {
    const sim = new Sim().boot();
    sim.arrive("e1", "EAST", "EMERGENCY");
    sim.arrive("e2", "NORTH", "EMERGENCY");
    expect(sim.s.emergency.queue.map((e) => e.vehicleId)).toEqual(["e2"]);
    sim.advance(200);
    sim.clear("e1", "EAST");
    expect(sim.s.emergency.active?.vehicleId).toBe("e2");
    sim.advance(200);
    expect(sim.s.activePhase).toBe("NS");
  });

  it("releases the hold after max_emergency_hold_ms", () => {
    const sim = new Sim().boot();
    sim.arrive("amb", "EAST", "EMERGENCY");
    sim.advance(1300, 50);
    expect(sim.types()).toContain("EMERGENCY_MAX_HOLD_REACHED");
    expect(sim.s.mode).toBe("AUTOMATIC");
  });

  it("suspends manual control and resumes it if the override has not expired", () => {
    const sim = new Sim({ ...cfg, manual_override_ttl_ms: 5000 }).boot();
    sim.apply({ type: "MANUAL_GREEN_REQUEST", direction: "NORTH", operatorId: "op" });
    sim.arrive("amb", "EAST", "EMERGENCY");
    expect(sim.s.mode).toBe("EMERGENCY");
    expect(sim.s.manual).not.toBeNull();
    sim.advance(200);
    sim.clear("amb", "EAST");
    expect(sim.s.mode).toBe("MANUAL");
    expect(sim.types()).toContain("MANUAL_OVERRIDE_RESUMED");
    expect(sim.s.nextPhase).toBe("NS");
  });

  it("queues an emergency that arrives during fail-safe and serves it after recovery", () => {
    const sim = new Sim().boot();
    sim.autoAck = false;
    sim.apply({ type: "MANUAL_GREEN_REQUEST", direction: "EAST" });
    sim.ack(undefined, "NACK");
    sim.arrive("amb", "EAST", "EMERGENCY");
    expect(sim.types()).toContain("EMERGENCY_QUEUED");
    sim.ack();
    expect(sim.s.mode).toBe("EMERGENCY");
    expect(sim.s.nextPhase).toBe("EW");
  });
});

describe("operator commands", () => {
  it("rejects manual control in fail-safe and during an emergency, and audits it", () => {
    const sim = new Sim();
    const degraded = sim.apply({ type: "MANUAL_GREEN_REQUEST", direction: "EAST" });
    expect(degraded.rejection?.code).toBe("FAILSAFE_ACTIVE");
    sim.boot();
    sim.arrive("amb", "WEST", "EMERGENCY");
    const em = sim.apply({ type: "MANUAL_GREEN_REQUEST", direction: "NORTH" });
    expect(em.rejection?.code).toBe("EMERGENCY_ACTIVE");
    expect(sim.types().filter((t) => t === "COMMAND_REJECTED")).toHaveLength(2);
  });

  it("latest request wins and is audited as superseding the earlier one", () => {
    const sim = new Sim().boot();
    sim.autoAck = false;
    sim.apply({ type: "MANUAL_GREEN_REQUEST", direction: "EAST", operatorId: "one" });
    sim.apply({ type: "MANUAL_GREEN_REQUEST", direction: "NORTH", operatorId: "two" });
    expect(sim.s.stage).toBe("YELLOW"); // clearance already started is never cut short
    expect(sim.s.nextPhase).toBe("NS");
    expect(sim.s.manual?.operatorId).toBe("two");
    expect(sim.types()).toContain("MANUAL_OVERRIDE_SUPERSEDED");
  });

  it("expires a manual override back to automatic", () => {
    const sim = new Sim().boot();
    sim.apply({ type: "MANUAL_GREEN_REQUEST", direction: "NORTH" });
    expect(sim.s.mode).toBe("MANUAL");
    sim.advance(510, 10);
    expect(sim.s.mode).toBe("AUTOMATIC");
    expect(sim.types()).toContain("MANUAL_OVERRIDE_EXPIRED");
  });

  it("returns to automatic, and treats a repeat as a no-op", () => {
    const sim = new Sim().boot();
    sim.apply({ type: "MANUAL_GREEN_REQUEST", direction: "EAST" });
    expect(sim.apply({ type: "RETURN_TO_AUTOMATIC" }).outcome).toBe("ACCEPTED");
    expect(sim.apply({ type: "RETURN_TO_AUTOMATIC" }).outcome).toBe("NOOP");
  });
});

describe("invariants under random input", () => {
  it("never commands conflicting greens or skips clearance across 3,000 random steps", () => {
    let seed = 20261206;
    const rand = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
    const pick = <T>(xs: readonly T[]) => xs[Math.floor(rand() * xs.length)];
    const sim = new Sim({ ...cfg, approaches: ["NORTH", "SOUTH", "EAST", "WEST"] });
    sim.autoAck = false;
    sim.apply({ type: "RECOVER" });
    let lastStageChangeAt = 0;
    const modesSeen = new Set<string>();
    let phaseChanges = 0;
    for (let i = 0; i < 3000; i++) {
      const prev = sim.s;
      const r = rand();
      const dir = pick(DIRECTIONS);
      const pending = sim.s.controller.pending;
      sim.t += Math.floor(rand() * 40);
      if (r < 0.2) sim.arrive(`v${Math.floor(rand() * 30)}`, dir, pick(["TRUCK", "FORKLIFT", "EMPLOYEE_VEHICLE", "EMERGENCY"] as const), Math.floor(rand() * 6));
      else if (r < 0.35) sim.clear(`v${Math.floor(rand() * 30)}`, dir, Math.floor(rand() * 6));
      else if (r < 0.42) sim.apply({ type: "MANUAL_GREEN_REQUEST", direction: dir, ttlMs: 400 });
      else if (r < 0.45) sim.apply({ type: "RETURN_TO_AUTOMATIC" });
      else if (r < 0.75 && pending) {
        const x = rand();
        sim.ack(x < 0.03 ? "bogus" : pending.id, x < 0.94 ? "ACK" : x < 0.97 ? "NACK" : "OFFLINE");
      } else sim.apply({ type: "TICK" });

      const s = sim.s;
      expect(hasConflictingGreens(s.desired)).toBe(false);
      if (s.stage === "ALL_RED") expect(Object.values(s.desired).every((x) => x === "RED")).toBe(true);
      for (const d of DIRECTIONS)
        expect(s.queues[d]).toBe(Object.values(s.vehicles).filter((v) => v.direction === d).length);
      modesSeen.add(s.mode);
      if (s.activePhase !== prev.activePhase) {
        phaseChanges++;
        expect(prev.stage).toBe("ALL_RED");
        expect(sim.t - lastStageChangeAt).toBeGreaterThanOrEqual(50);
      }
      if (s.stage !== prev.stage) lastStageChangeAt = sim.t;
    }
    // make sure the walk actually reached the interesting states
    expect([...modesSeen].sort()).toEqual(["AUTOMATIC", "DEGRADED", "EMERGENCY", "MANUAL"]);
    expect(phaseChanges).toBeGreaterThan(10);
  });
});

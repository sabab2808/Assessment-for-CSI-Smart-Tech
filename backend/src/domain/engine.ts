export const DIRECTIONS = ["NORTH", "SOUTH", "EAST", "WEST"] as const;
export type Direction = (typeof DIRECTIONS)[number];
export type Signal = "RED" | "YELLOW" | "GREEN";
export type Phase = "NS" | "EW";
export type Mode = "AUTOMATIC" | "MANUAL" | "EMERGENCY" | "DEGRADED";
export type Signals = Record<Direction, Signal>;
export interface Config {
  id: string;
  name: string;
  yellow_ms: number;
  all_red_ms: number;
  min_green_ms: number;
  max_green_ms: number;
  manual_override_ttl_ms: number;
  phaseGroups?: { NS: Direction[]; EW: Direction[] };
  ack_timeout_ms?: number;
  weights?: Partial<{
    queue: number;
    priority: number;
    wait: number;
    hysteresis: number;
    starvation_bonus: number;
    starvation_threshold_ms: number;
    max_emergency_hold_ms: number;
  }>;
}
export interface Vehicle {
  direction: Direction;
  type: "EMERGENCY" | "TRUCK" | "FORKLIFT" | "EMPLOYEE_VEHICLE";
  sequence: number;
  arrivedAt: number;
}
export interface State {
  config: Config;
  mode: Mode;
  desired: Signals;
  actual: Signals;
  controller: "ONLINE" | "OFFLINE" | "UNKNOWN";
  stage: "GREEN" | "YELLOW" | "ALL_RED";
  active: Phase;
  pending: Phase | null;
  deadline: number | null;
  greenSince: number;
  queues: Record<Direction, number>;
  version: number;
  pendingCommand: string | null;
  pendingSentAt: number | null;
  manual: { direction: Direction; expires: number; operatorId?: string } | null;
  vehicles: Record<string, Vehicle>;
  tombstones: Record<string, number>;
  lastSequence: Record<string, number>;
  emergencyQueue: Array<{
    vehicleId: string;
    direction: Direction;
    arrivedAt: number;
  }>;
  activeEmergency: {
    vehicleId: string;
    direction: Direction;
    expires: number | null;
  } | null;
  seen: Set<string>;
  audit: Array<{
    at: number;
    type: string;
    detail?: unknown;
    modeBefore: Mode;
    modeAfter: Mode;
  }>;
}
export type Input =
  | {
      type: "ARRIVE" | "CLEAR";
      eventId: string;
      vehicleId: string;
      direction: Direction;
      vehicleType?: Vehicle["type"];
      sequence?: number;
    }
  | { type: "MANUAL"; direction: Direction; ttl: number; operatorId?: string }
  | { type: "AUTO" }
  | { type: "ACK"; commandId: string; result: "ACK" | "NACK" | "OFFLINE" }
  | {
      type: "EMERGENCY";
      vehicleId: string;
      direction: Direction;
      arrivedAt?: number;
    }
  | { type: "TICK" }
  | { type: "RECOVER" };
export const phaseOf = (d: Direction, config?: Config): Phase =>
  (config?.phaseGroups?.NS ?? ["NORTH", "SOUTH"]).includes(d) ? "NS" : "EW";
const reds = (): Signals => ({
  NORTH: "RED",
  SOUTH: "RED",
  EAST: "RED",
  WEST: "RED",
});
export function createState(config: Config): State {
  const initialSignals = reds();
  for (const d of config.phaseGroups?.NS ?? ["NORTH", "SOUTH"])
    initialSignals[d] = "GREEN";
  return {
    config,
    mode: "AUTOMATIC",
    desired: { ...initialSignals },
    actual: { ...initialSignals },
    controller: "ONLINE",
    stage: "GREEN",
    active: "NS",
    pending: null,
    deadline: null,
    greenSince: 0,
    queues: { NORTH: 0, SOUTH: 0, EAST: 0, WEST: 0 },
    version: 0,
    pendingCommand: null,
    pendingSentAt: null,
    manual: null,
    vehicles: {},
    tombstones: {},
    lastSequence: {},
    emergencyQueue: [],
    activeEmergency: null,
    seen: new Set(),
    audit: [],
  };
}
function invariant(s: State) {
  const ns = s.config.phaseGroups?.NS ?? ["NORTH", "SOUTH"];
  const ew = s.config.phaseGroups?.EW ?? ["EAST", "WEST"];
  const conflictingGreen = (signals: Signals) =>
    ns.some((d) => signals[d] === "GREEN") &&
    ew.some((d) => signals[d] === "GREEN");
  if (conflictingGreen(s.desired) || conflictingGreen(s.actual))
    throw new Error("CONFLICTING_GREENS");
  if (
    s.stage === "ALL_RED" &&
    Object.values(s.desired).some((x) => x !== "RED")
  )
    throw new Error("ALL_RED_MUST_BE_RED");
}
const DEFAULT_WEIGHTS = {
  queue: 10,
  priority: 1,
  wait: 0.1,
  hysteresis: 10,
  starvation_bonus: 1000,
  starvation_threshold_ms: 60000,
  max_emergency_hold_ms: 120000,
};
const greens = (p: Phase, config: Config): Signals => {
  const x = reds();
  for (const d of DIRECTIONS) if (phaseOf(d, config) === p) x[d] = "GREEN";
  return x;
};
function phaseScore(s: State, p: Phase, now: number) {
  const w = { ...DEFAULT_WEIGHTS, ...s.config.weights };
  const dirs = DIRECTIONS.filter((d) => phaseOf(d, s.config) === p);
  const vehicles = Object.values(s.vehicles).filter((v) =>
    dirs.includes(v.direction),
  );
  const q = dirs.reduce((n, d) => n + s.queues[d], 0);
  const priority = vehicles.reduce(
    (n, v) =>
      n +
      { EMERGENCY: 100, TRUCK: 30, FORKLIFT: 20, EMPLOYEE_VEHICLE: 10 }[v.type],
    0,
  );
  const oldest = vehicles.length
    ? Math.max(...vehicles.map((v) => now - v.arrivedAt))
    : 0;
  return (
    q * w.queue +
    priority * w.priority +
    (oldest / 1000) * w.wait +
    (oldest >= w.starvation_threshold_ms ? w.starvation_bonus : 0)
  );
}
function transition(
  s: State,
  target: Phase,
  now: number,
  send: (signals: Signals) => void,
) {
  if (s.stage === "YELLOW" || s.stage === "ALL_RED") {
    s.pending = target;
    return;
  }
  if (target === s.active) return;
  s.pending = target;
  s.stage = "YELLOW";
  s.deadline = null;
  const y = reds();
  for (const d of DIRECTIONS)
    if (phaseOf(d, s.config) === s.active) y[d] = "YELLOW";
  send(y);
}
export function decide(
  old: State,
  input: Input,
  now: number,
): {
  state: State;
  effects: Array<{ type: "SEND"; commandId: string; signals: Signals }>;
} {
  const s = structuredClone(old) as State;
  const effects: Array<{ type: "SEND"; commandId: string; signals: Signals }> =
    [];
  const log = (type: string, detail?: unknown) =>
    s.audit.push({
      at: now,
      type,
      detail,
      modeBefore: old.mode,
      modeAfter: s.mode,
    });
  const send = (signals: Signals) => {
    const id = `${s.config.id}-${s.version + 1}-${now}`;
    s.pendingCommand = id;
    s.pendingSentAt = now;
    s.desired = signals;
    effects.push({ type: "SEND", commandId: id, signals });
  };
  if (input.type === "ARRIVE" || input.type === "CLEAR") {
    if (s.seen.has(input.eventId)) {
      log("DUPLICATE", input.eventId);
    } else {
      s.seen.add(input.eventId);
      const prev = s.lastSequence[input.vehicleId] ?? -1;
      const seq = input.sequence ?? prev + 1;
      if (seq <= prev) {
        log("IGNORED_STALE", input);
      } else {
        s.lastSequence[input.vehicleId] = seq;
        if (input.type === "ARRIVE") {
          if (input.vehicleId in s.tombstones) {
            delete s.tombstones[input.vehicleId];
            log("LATE_ARRIVAL_IGNORED", input);
          } else if (!(input.vehicleId in s.vehicles)) {
            s.vehicles[input.vehicleId] = {
              direction: input.direction,
              type: input.vehicleType ?? "EMPLOYEE_VEHICLE",
              sequence: seq,
              arrivedAt: now,
            };
            s.queues[input.direction]++;
            log("VEHICLE_ARRIVED", input);
          }
        } else if (input.vehicleId in s.vehicles) {
          const v = s.vehicles[input.vehicleId];
          delete s.vehicles[input.vehicleId];
          s.queues[v.direction] = Math.max(0, s.queues[v.direction] - 1);
          s.emergencyQueue = s.emergencyQueue.filter(
            (e) => e.vehicleId !== input.vehicleId,
          );
          if (s.activeEmergency?.vehicleId === input.vehicleId)
            s.activeEmergency = null;
          log("VEHICLE_CLEARED", input);
        } else {
          s.tombstones[input.vehicleId] = seq;
          log("CLEARED_TOMBSTONE", input);
        }
      }
    }
    if (
      input.type === "CLEAR" &&
      s.mode === "EMERGENCY" &&
      !s.activeEmergency
    ) {
      const next = s.emergencyQueue.shift();
      if (next) {
        s.activeEmergency = { ...next, expires: null };
        transition(s, phaseOf(next.direction, s.config), now, send);
      } else {
        s.mode = s.manual && s.manual.expires > now ? "MANUAL" : "AUTOMATIC";
        if (s.mode === "AUTOMATIC") s.manual = null;
        else if (s.manual && phaseOf(s.manual.direction, s.config) !== s.active)
          transition(s, phaseOf(s.manual.direction, s.config), now, send);
        log("EMERGENCY_ENDED");
      }
    }
  } else if (input.type === "MANUAL") {
    if (s.mode === "DEGRADED" || s.mode === "EMERGENCY")
      throw new Error("COMMAND_NOT_ALLOWED");
    s.manual = {
      direction: input.direction,
      expires: now + input.ttl,
      operatorId: input.operatorId,
    };
    s.mode = "MANUAL";
    const p = phaseOf(input.direction, s.config);
    if (s.stage === "YELLOW" || s.stage === "ALL_RED") {
      if (s.pending && s.pending !== p)
        log("SUPERSEDED", {
          superseded_phase: s.pending,
          replacement: p,
          operatorId: input.operatorId,
        });
      s.pending = p;
      log("MANUAL_TARGET_QUEUED", input);
    } else if (p !== s.active) transition(s, p, now, send);
    log("MANUAL_REQUEST", input);
  } else if (input.type === "AUTO") {
    if (s.mode === "AUTOMATIC") {
      log("RETURN_TO_AUTOMATIC_NOOP");
    } else if (s.mode !== "MANUAL")
      throw new Error("RETURN_TO_AUTO_NOT_ALLOWED");
    else {
      s.manual = null;
      s.mode = "AUTOMATIC";
      if (s.stage === "GREEN") {
        const other = s.active === "NS" ? "EW" : "NS";
        if (
          DIRECTIONS.some(
            (d) => phaseOf(d, s.config) === other && s.queues[d] > 0,
          )
        )
          transition(s, other, now, send);
      }
      log("RETURN_TO_AUTOMATIC");
    }
  } else if (input.type === "ACK") {
    if (input.commandId !== s.pendingCommand) {
      log("STALE_ACK", input);
      s.version++;
      return { state: s, effects };
    }
    if (input.result !== "ACK") {
      s.mode = "DEGRADED";
      s.controller = input.result === "OFFLINE" ? "OFFLINE" : "ONLINE";
      s.pending = null;
      s.stage = "ALL_RED";
      s.deadline = null;
      send(reds());
      log("CONTROLLER_FAILURE", input);
    } else {
      const recovering = s.mode === "DEGRADED" && s.stage === "ALL_RED";
      s.actual = { ...s.desired };
      s.pendingCommand = null;
      s.pendingSentAt = null;
      s.controller = "ONLINE";
      if (s.stage === "YELLOW") {
        s.deadline = now + s.config.yellow_ms;
        log("YELLOW_ACK", input);
      } else if (s.stage === "ALL_RED") {
        s.deadline = now + s.config.all_red_ms;
        if (recovering) {
          const emergency = s.emergencyQueue.shift();
          if (emergency) {
            s.activeEmergency = { ...emergency, expires: null };
            s.pending = phaseOf(emergency.direction, s.config);
            s.mode = "EMERGENCY";
          } else {
            s.mode =
              s.manual && s.manual.expires > now ? "MANUAL" : "AUTOMATIC";
            if (
              s.mode === "MANUAL" &&
              s.manual &&
              phaseOf(s.manual.direction, s.config) !== s.active
            )
              s.pending = phaseOf(s.manual.direction, s.config);
          }
          log("RECOVERY_CONFIRMED", input);
        } else log("ALL_RED_ACK", input);
      } else {
        s.greenSince = now;
        if (s.mode === "EMERGENCY" && s.activeEmergency)
          s.activeEmergency.expires =
            now +
            ((s.config.weights ?? DEFAULT_WEIGHTS).max_emergency_hold_ms ??
              DEFAULT_WEIGHTS.max_emergency_hold_ms);
        s.deadline =
          s.mode === "EMERGENCY"
            ? (s.activeEmergency?.expires ??
              now + DEFAULT_WEIGHTS.max_emergency_hold_ms)
            : now + s.config.min_green_ms;
        log("CONTROLLER_ACK", input);
      }
    }
  } else if (input.type === "EMERGENCY") {
    if (
      !s.emergencyQueue.some((e) => e.vehicleId === input.vehicleId) &&
      s.activeEmergency?.vehicleId !== input.vehicleId
    ) {
      const e = {
        vehicleId: input.vehicleId,
        direction: input.direction,
        arrivedAt: input.arrivedAt ?? now,
      };
      if (s.mode === "DEGRADED") {
        s.emergencyQueue.push(e);
        log("EMERGENCY_DEFERRED_DEGRADED", e);
      } else if (s.activeEmergency) s.emergencyQueue.push(e);
      else {
        s.activeEmergency = { ...e, expires: null };
        s.mode = "EMERGENCY";
        transition(s, phaseOf(e.direction, s.config), now, send);
        if (s.stage === "GREEN" && phaseOf(e.direction, s.config) === s.active)
          s.activeEmergency.expires =
            now +
            ((s.config.weights ?? DEFAULT_WEIGHTS).max_emergency_hold_ms ??
              DEFAULT_WEIGHTS.max_emergency_hold_ms);
      }
      log("EMERGENCY_ARRIVED", e);
    }
  } else if (input.type === "RECOVER") {
    const active = s.activeEmergency
      ? {
          vehicleId: s.activeEmergency.vehicleId,
          direction: s.activeEmergency.direction,
          arrivedAt: s.vehicles[s.activeEmergency.vehicleId]?.arrivedAt ?? now,
        }
      : null;
    const candidates = [
      ...(active ? [active] : []),
      ...s.emergencyQueue,
    ].filter((e) => s.vehicles[e.vehicleId]?.type === "EMERGENCY");
    const ids = new Set<string>();
    s.emergencyQueue = candidates
      .filter((e) => {
        if (ids.has(e.vehicleId)) return false;
        ids.add(e.vehicleId);
        return true;
      })
      .map(({ vehicleId, direction, arrivedAt }) => ({
        vehicleId,
        direction,
        arrivedAt,
      }));
    s.activeEmergency = null;
    if (s.manual && s.manual.expires <= now) s.manual = null;
    s.mode = "DEGRADED";
    s.controller = "UNKNOWN";
    s.stage = "ALL_RED";
    s.deadline = null;
    s.pending = null;
    s.pendingSentAt = null;
    send(reds());
    log("RECOVERY_BOOT");
  } else if (input.type === "TICK") {
    if (
      s.pendingCommand &&
      s.pendingSentAt !== null &&
      now - s.pendingSentAt >= (s.config.ack_timeout_ms ?? 5000)
    ) {
      s.mode = "DEGRADED";
      s.pending = null;
      s.stage = "ALL_RED";
      s.deadline = null;
      s.controller = "UNKNOWN";
      send(reds());
      log("ACK_TIMEOUT");
    }
    if (s.mode === "MANUAL" && s.manual && now >= s.manual.expires) {
      s.manual = null;
      s.mode = "AUTOMATIC";
      log("MANUAL_EXPIRED");
      if (s.stage === "GREEN") {
        const other = s.active === "NS" ? "EW" : "NS";
        if (
          DIRECTIONS.some(
            (d) => phaseOf(d, s.config) === other && s.queues[d] > 0,
          )
        )
          transition(s, other, now, send);
      }
    }
    if (
      s.mode === "EMERGENCY" &&
      s.activeEmergency &&
      s.activeEmergency.expires !== null &&
      now >= s.activeEmergency.expires
    ) {
      log("EMERGENCY_MAX_HOLD", s.activeEmergency);
      s.activeEmergency = null;
      const next = s.emergencyQueue.shift();
      if (next) {
        s.activeEmergency = { ...next, expires: null };
        transition(s, phaseOf(next.direction, s.config), now, send);
      } else {
        s.mode = s.manual && s.manual.expires > now ? "MANUAL" : "AUTOMATIC";
        if (s.mode === "AUTOMATIC") s.manual = null;
        else if (s.manual && phaseOf(s.manual.direction, s.config) !== s.active)
          transition(s, phaseOf(s.manual.direction, s.config), now, send);
      }
    }
    if (
      s.mode !== "DEGRADED" &&
      s.deadline !== null &&
      now >= s.deadline &&
      !s.pendingCommand
    ) {
      if (s.stage === "YELLOW") {
        s.stage = "ALL_RED";
        s.deadline = null;
        send(reds());
      } else if (s.stage === "ALL_RED") {
        s.stage = "GREEN";
        s.active = s.pending ?? s.active;
        s.pending = null;
        s.deadline = null;
        s.greenSince = now;
        send(greens(s.active, s.config));
      } else if (s.stage === "GREEN" && s.mode === "AUTOMATIC") {
        const other = s.active === "NS" ? "EW" : "NS";
        const w = { ...DEFAULT_WEIGHTS, ...s.config.weights };
        const currentCount = DIRECTIONS.filter(
          (d) => phaseOf(d, s.config) === s.active,
        ).reduce((n, d) => n + s.queues[d], 0);
        const otherVehicles = Object.values(s.vehicles).filter(
          (v) => phaseOf(v.direction, s.config) === other,
        );
        const otherCount = otherVehicles.length;
        const maxed = now - s.greenSince >= s.config.max_green_ms;
        const starved = otherVehicles.some(
          (v) => now - v.arrivedAt >= w.starvation_threshold_ms,
        );
        const switchNow =
          otherCount > 0 &&
          (currentCount === 0 ||
            maxed ||
            starved ||
            (now - s.greenSince >= s.config.min_green_ms &&
              phaseScore(s, other, now) >
                phaseScore(s, s.active, now) + w.hysteresis));
        if (switchNow) transition(s, other, now, send);
        else s.deadline = now + s.config.min_green_ms;
      }
    }
  }
  s.version++;
  invariant(s);
  return { state: s, effects };
}

/**
 * Junction state machine: decide(state, input, now) -> Decision.
 *
 * Pure and synchronous. It never reads the clock, never touches I/O and never
 * mutates its input. Side effects (controller commands, audit rows) come back
 * as data for the application layer to persist and dispatch.
 */
import {
  DIRECTIONS,
  PHASE_OF,
  allRed,
  countQueues,
  opposite,
  type CommandStatus,
  type ControllerResult,
  type Direction,
  type EmergencyRequest,
  type JunctionState,
  type Mode,
  type Phase,
  type Signals,
  type Stage,
  type VehicleType,
} from "./model.js";
import { assertSafe, hasConflictingGreens, sameSignals } from "./safety.js";
import { approachesOf, phaseScores } from "./scoring.js";

export * from "./model.js";
export { SafetyViolation, hasConflictingGreens } from "./safety.js";
export { phaseScores, phaseScore, type PhaseScore } from "./scoring.js";

export interface TelemetryInput {
  type: "VEHICLE_ARRIVED" | "VEHICLE_CLEARED";
  vehicleId: string;
  vehicleType: VehicleType;
  direction: Direction;
  sequence: number;
}

export type Input =
  | TelemetryInput
  | {
      type: "MANUAL_GREEN_REQUEST";
      direction: Direction;
      ttlMs?: number;
      operatorId?: string | null;
    }
  | { type: "RETURN_TO_AUTOMATIC"; operatorId?: string | null }
  | {
      type: "CONTROLLER_RESPONSE";
      commandId: string;
      result: ControllerResult;
      /** what the controller says it is physically showing (optional) */
      reported?: Signals;
    }
  | { type: "TICK" }
  | { type: "RECOVER" };

export type Outcome =
  | "APPLIED"
  | "STALE"
  | "REPEATED_ARRIVAL"
  | "CLEARED_BEFORE_ARRIVAL"
  | "ACCEPTED"
  | "NOOP"
  | "REJECTED";

export interface AuditEntry {
  type: string;
  direction?: Direction | null;
  vehicleId?: string | null;
  commandId?: string | null;
  detail: Record<string, unknown>;
}

export interface SendSignals {
  type: "SEND_SIGNALS";
  commandId: string;
  stage: Stage;
  signals: Signals;
  reason: string;
}

export interface Passage {
  vehicleId: string;
  direction: Direction;
  vehicleType: VehicleType;
  arrivedAt: number;
  clearedAt: number;
}

export interface Decision {
  state: JunctionState;
  /** false when the input had no observable effect (e.g. an idle tick) */
  changed: boolean;
  outcome: Outcome;
  rejection: { code: string; message: string } | null;
  modeBefore: Mode;
  audit: AuditEntry[];
  effects: SendSignals[];
  commandUpdates: Array<{ commandId: string; status: CommandStatus }>;
  passages: Passage[];
}

class Ctx {
  audit: AuditEntry[] = [];
  effects: SendSignals[] = [];
  commandUpdates: Decision["commandUpdates"] = [];
  passages: Passage[] = [];
  outcome: Outcome = "APPLIED";
  rejection: Decision["rejection"] = null;
  constructor(
    public s: JunctionState,
    public now: number,
  ) {}
  log(entry: AuditEntry) {
    this.audit.push(entry);
  }
  reject(
    code: string,
    message: string,
    detail: Record<string, unknown>,
    type = "COMMAND_REJECTED",
  ) {
    this.outcome = "REJECTED";
    this.rejection = { code, message };
    this.log({ type, detail: { code, message, ...detail } });
  }
}

const greensFor = (s: JunctionState, phase: Phase): Signals => {
  const x = allRed();
  for (const d of approachesOf(s, phase)) x[d] = "GREEN";
  return x;
};

const yellowFor = (s: JunctionState, phase: Phase): Signals => {
  const x = allRed();
  for (const d of approachesOf(s, phase)) x[d] = "YELLOW";
  return x;
};

/* ---------------------------------------------------------------- commands */

function send(ctx: Ctx, signals: Signals, reason: string) {
  const s = ctx.s;
  if (s.controller.pending)
    ctx.commandUpdates.push({
      commandId: s.controller.pending.id,
      status: "SUPERSEDED",
    });
  s.controller.commandSeq += 1;
  const id = `${s.config.id}-cmd-${s.controller.commandSeq}`;
  s.controller.pending = { id, stage: s.stage, signals, sentAt: ctx.now };
  s.desired = signals;
  ctx.effects.push({ type: "SEND_SIGNALS", commandId: id, stage: s.stage, signals, reason });
  ctx.log({
    type: "SIGNAL_COMMAND_SENT",
    commandId: id,
    detail: { stage: s.stage, signals, reason },
  });
}

/* ------------------------------------------------------------ stage machine */

/** Start GREEN -> YELLOW -> ALL_RED -> GREEN(target), or retarget a clearance already running. */
function beginChange(
  ctx: Ctx,
  target: Phase,
  reason: string,
  extra: Record<string, unknown> = {},
) {
  const s = ctx.s;
  if (s.mode === "DEGRADED") return;
  if (s.stage !== "GREEN") {
    if (s.nextPhase !== target) {
      ctx.log({
        type: "PHASE_TARGET_CHANGED",
        detail: { from: s.nextPhase, to: target, reason },
      });
      s.nextPhase = target;
    }
    return;
  }
  if (target === s.activePhase) return;
  s.nextPhase = target;
  s.stage = "YELLOW";
  s.stageEndsAt = null;
  s.greenSince = null;
  ctx.log({
    type: "PHASE_CHANGE_STARTED",
    detail: { from: s.activePhase, to: target, reason, ...extra },
  });
  send(ctx, yellowFor(s, s.activePhase), `CLEARANCE_${reason}`);
}

/** Called when the controller confirms the pending command. Stage timers start here. */
function onConfirmed(ctx: Ctx, stage: Stage) {
  const s = ctx.s;
  const c = s.config;
  if (stage === "YELLOW") s.stageEndsAt = ctx.now + c.yellow_ms;
  else if (stage === "ALL_RED") {
    s.stageEndsAt = ctx.now + c.all_red_ms;
    if (s.mode === "DEGRADED") recoverFromFailsafe(ctx);
  } else {
    s.greenSince = ctx.now;
    s.stageEndsAt = ctx.now + c.min_green_ms;
    const e = s.emergency.active;
    if (
      s.mode === "EMERGENCY" &&
      e &&
      PHASE_OF[e.direction] === s.activePhase &&
      e.holdUntil === null
    )
      e.holdUntil = ctx.now + c.max_emergency_hold_ms;
  }
}

function advanceStage(ctx: Ctx) {
  const s = ctx.s;
  if (s.controller.pending) return; // nothing moves until the last command is confirmed
  if (s.stageEndsAt === null || ctx.now < s.stageEndsAt) return;
  if (s.stage === "YELLOW") {
    s.stage = "ALL_RED";
    s.stageEndsAt = null;
    send(ctx, allRed(), "CLEARANCE_ALL_RED");
  } else if (s.stage === "ALL_RED" && s.mode !== "DEGRADED") {
    const from = s.activePhase;
    s.activePhase = s.nextPhase ?? s.activePhase;
    s.nextPhase = null;
    s.stage = "GREEN";
    s.stageEndsAt = null;
    send(ctx, greensFor(s, s.activePhase), from === s.activePhase ? "GREEN_RESUME" : "GREEN_NEW_PHASE");
  }
}

/** Automatic scheduling. Runs only on a confirmed green after min green has elapsed. */
function schedule(ctx: Ctx) {
  const s = ctx.s;
  if (
    s.mode !== "AUTOMATIC" ||
    s.stage !== "GREEN" ||
    s.controller.pending ||
    s.greenSince === null ||
    ctx.now - s.greenSince < s.config.min_green_ms
  )
    return;
  const other = opposite(s.activePhase);
  const scores = phaseScores(s, ctx.now);
  if (scores[other].vehicles === 0) return; // never switch toward an empty phase
  const greenFor = ctx.now - s.greenSince;
  const reason =
    scores[s.activePhase].vehicles === 0
      ? "QUEUE_EMPTY"
      : greenFor >= s.config.max_green_ms
        ? "MAX_GREEN"
        : scores[other].starving
          ? "STARVATION"
          : scores[other].total >
              scores[s.activePhase].total + s.config.weights.hysteresis
            ? "SCORE"
            : null;
  if (reason)
    beginChange(ctx, other, reason, {
      scores: { NS: scores.NS.total, EW: scores.EW.total },
      green_for_ms: greenFor,
    });
}

/* ---------------------------------------------------------------- failsafe */

function enterFailsafe(ctx: Ctx, reason: string, detail: Record<string, unknown>) {
  const s = ctx.s;
  const already = s.mode === "DEGRADED";
  s.mode = "DEGRADED";
  s.stage = "ALL_RED";
  s.stageEndsAt = null;
  s.nextPhase = null;
  s.greenSince = null;
  if (s.emergency.active) {
    const { vehicleId, direction, arrivedAt } = s.emergency.active;
    s.emergency.queue.unshift({ vehicleId, direction, arrivedAt });
    s.emergency.active = null;
  }
  if (!already || !s.failsafe) {
    s.failsafe = { reason, since: ctx.now, retries: 0, retryAt: null };
    ctx.log({ type: "FAILSAFE_ENTERED", detail: { reason, ...detail } });
    send(ctx, allRed(), "FAILSAFE");
    return;
  }
  // Already in fail-safe and the all-red command failed too: back off instead of hammering.
  s.failsafe.reason = reason;
  s.failsafe.retries += 1;
  const delay = Math.min(
    s.config.ack_timeout_ms * 2 ** (s.failsafe.retries - 1),
    60_000,
  );
  s.failsafe.retryAt = ctx.now + delay;
  ctx.log({
    type: "FAILSAFE_RETRY_SCHEDULED",
    detail: { reason, attempt: s.failsafe.retries, retry_in_ms: delay, ...detail },
  });
}

/** All-red confirmed while DEGRADED: the junction is provably safe again. Pick what runs next. */
function recoverFromFailsafe(ctx: Ctx) {
  const s = ctx.s;
  const f = s.failsafe;
  ctx.log({
    type: "FAILSAFE_CLEARED",
    detail: {
      reason: f?.reason ?? null,
      duration_ms: f ? ctx.now - f.since : null,
      retries: f?.retries ?? 0,
    },
  });
  s.failsafe = null;
  const next = s.emergency.queue.shift();
  if (next) {
    s.mode = "EMERGENCY";
    s.emergency.active = { ...next, since: ctx.now, holdUntil: null };
    s.nextPhase = PHASE_OF[next.direction];
    ctx.log({
      type: "EMERGENCY_PREEMPTION_STARTED",
      direction: next.direction,
      vehicleId: next.vehicleId,
      detail: { phase: s.nextPhase, after: "FAILSAFE_RECOVERY" },
    });
  } else if (s.manual && s.manual.expiresAt > ctx.now) {
    s.mode = "MANUAL";
    s.nextPhase = s.manual.phase;
  } else {
    s.manual = null;
    s.mode = "AUTOMATIC";
    const scores = phaseScores(s, ctx.now);
    s.nextPhase =
      scores.EW.total > scores.NS.total
        ? "EW"
        : scores.NS.total > scores.EW.total
          ? "NS"
          : s.activePhase;
  }
}

/* --------------------------------------------------------------- emergency */

function activateEmergency(ctx: Ctx, e: EmergencyRequest) {
  const s = ctx.s;
  const phase = PHASE_OF[e.direction];
  s.mode = "EMERGENCY";
  s.emergency.active = { ...e, since: ctx.now, holdUntil: null };
  ctx.log({
    type: "EMERGENCY_PREEMPTION_STARTED",
    direction: e.direction,
    vehicleId: e.vehicleId,
    detail: { phase, manual_suspended: s.manual !== null },
  });
  if (s.stage === "GREEN" && s.activePhase === phase) {
    // Already green for the emergency. Start the hold now if that green is confirmed.
    if (s.greenSince !== null)
      s.emergency.active.holdUntil = ctx.now + s.config.max_emergency_hold_ms;
  } else beginChange(ctx, phase, "EMERGENCY", { vehicle_id: e.vehicleId });
}

function requestEmergency(ctx: Ctx, vehicleId: string, direction: Direction) {
  const s = ctx.s;
  const e = { vehicleId, direction, arrivedAt: ctx.now };
  if (s.mode === "DEGRADED" || s.emergency.active) {
    s.emergency.queue.push(e);
    ctx.log({
      type: "EMERGENCY_QUEUED",
      direction,
      vehicleId,
      detail: {
        reason: s.mode === "DEGRADED" ? "FAILSAFE_ACTIVE" : "ANOTHER_EMERGENCY_ACTIVE",
        position: s.emergency.queue.length,
      },
    });
    return;
  }
  activateEmergency(ctx, e);
}

function endEmergency(ctx: Ctx, why: "CLEARED" | "MAX_HOLD") {
  const s = ctx.s;
  const e = s.emergency.active!;
  ctx.log({
    type: "EMERGENCY_PREEMPTION_ENDED",
    direction: e.direction,
    vehicleId: e.vehicleId,
    detail: { reason: why, held_ms: ctx.now - e.since },
  });
  s.emergency.active = null;
  const next = s.emergency.queue.shift();
  if (next) return activateEmergency(ctx, next);
  if (s.manual && s.manual.expiresAt > ctx.now) {
    s.mode = "MANUAL";
    ctx.log({
      type: "MANUAL_OVERRIDE_RESUMED",
      direction: s.manual.direction,
      detail: { expires_at: s.manual.expiresAt },
    });
    beginChange(ctx, s.manual.phase, "MANUAL");
  } else {
    s.manual = null;
    s.mode = "AUTOMATIC";
  }
}

/* ---------------------------------------------------------------- telemetry */

function onArrival(ctx: Ctx, i: TelemetryInput) {
  const s = ctx.s;
  const present = s.vehicles[i.vehicleId];
  const gone = s.departed[i.vehicleId];
  const base = { direction: i.direction, vehicleId: i.vehicleId };
  if (present) {
    if (i.sequence <= present.sequence) {
      ctx.outcome = "STALE";
      ctx.log({ type: "TELEMETRY_STALE", ...base, detail: { event: i.type, sequence_no: i.sequence, last_sequence_no: present.sequence } });
    } else if (present.direction !== i.direction || present.type !== i.vehicleType) {
      // A newer arrival that contradicts what we hold for this vehicle means a clear was missed or two
      // devices share an id. Guessing (moving it, re-targeting an emergency) could desync queues from
      // reality, so refuse it until the sensor sends the clear. State and audit stay in agreement.
      ctx.reject(
        "VEHICLE_CONFLICT",
        `${i.vehicleId} is already waiting on ${present.direction} as ${present.type}; send its VEHICLE_CLEARED first`,
        {
          event: i.type,
          vehicle_id: i.vehicleId,
          sequence_no: i.sequence,
          reported_direction: i.direction,
          reported_type: i.vehicleType,
          present_direction: present.direction,
          present_type: present.type,
        },
        "TELEMETRY_REJECTED",
      );
    } else {
      present.sequence = i.sequence;
      ctx.outcome = "REPEATED_ARRIVAL";
      ctx.log({ type: "ARRIVAL_REPEATED", ...base, detail: { sequence_no: i.sequence } });
    }
    return;
  }
  if (gone && i.sequence <= gone.sequence) {
    ctx.outcome = "STALE";
    ctx.log({ type: "LATE_ARRIVAL_IGNORED", ...base, detail: { sequence_no: i.sequence, cleared_sequence_no: gone.sequence } });
    return;
  }
  delete s.departed[i.vehicleId];
  s.vehicles[i.vehicleId] = {
    direction: i.direction,
    type: i.vehicleType,
    sequence: i.sequence,
    arrivedAt: ctx.now,
  };
  ctx.log({
    type: "VEHICLE_ARRIVED",
    ...base,
    detail: { vehicle_type: i.vehicleType, sequence_no: i.sequence, queue_after: countQueues(s.vehicles)[i.direction] },
  });
  if (i.vehicleType === "EMERGENCY") requestEmergency(ctx, i.vehicleId, i.direction);
}

function onCleared(ctx: Ctx, i: TelemetryInput) {
  const s = ctx.s;
  const present = s.vehicles[i.vehicleId];
  const gone = s.departed[i.vehicleId];
  const base = { direction: i.direction, vehicleId: i.vehicleId };
  if (present) {
    if (i.sequence <= present.sequence) {
      ctx.outcome = "STALE";
      ctx.log({ type: "TELEMETRY_STALE", ...base, detail: { event: i.type, sequence_no: i.sequence, last_sequence_no: present.sequence } });
      return;
    }
    delete s.vehicles[i.vehicleId];
    s.departed[i.vehicleId] = { sequence: i.sequence, at: ctx.now };
    ctx.passages.push({
      vehicleId: i.vehicleId,
      direction: present.direction,
      vehicleType: present.type,
      arrivedAt: present.arrivedAt,
      clearedAt: ctx.now,
    });
    ctx.log({
      type: "VEHICLE_CLEARED",
      direction: present.direction,
      vehicleId: i.vehicleId,
      detail: { vehicle_type: present.type, sequence_no: i.sequence, wait_ms: ctx.now - present.arrivedAt },
    });
    if (s.emergency.active?.vehicleId === i.vehicleId) endEmergency(ctx, "CLEARED");
    else if (s.emergency.queue.some((e) => e.vehicleId === i.vehicleId)) {
      s.emergency.queue = s.emergency.queue.filter((e) => e.vehicleId !== i.vehicleId);
      ctx.log({ type: "EMERGENCY_DEQUEUED", ...base, detail: { reason: "CLEARED_WHILE_QUEUED" } });
    }
    return;
  }
  if (gone && i.sequence <= gone.sequence) {
    ctx.outcome = "STALE";
    ctx.log({ type: "TELEMETRY_STALE", ...base, detail: { event: i.type, sequence_no: i.sequence, last_sequence_no: gone.sequence } });
    return;
  }
  // Clear arrived before its arrival: remember it so the late arrival can't create a phantom vehicle.
  s.departed[i.vehicleId] = { sequence: i.sequence, at: ctx.now };
  ctx.outcome = "CLEARED_BEFORE_ARRIVAL";
  ctx.log({ type: "CLEAR_BEFORE_ARRIVAL", ...base, detail: { sequence_no: i.sequence } });
}

/* ----------------------------------------------------------------- operator */

function onManual(ctx: Ctx, i: Extract<Input, { type: "MANUAL_GREEN_REQUEST" }>) {
  const s = ctx.s;
  const detail = { command: i.type, direction: i.direction, operator_id: i.operatorId ?? null };
  if (!s.config.approaches.includes(i.direction))
    return ctx.reject("UNKNOWN_APPROACH", `${s.config.name} has no ${i.direction} approach`, detail);
  if (s.mode === "DEGRADED")
    return ctx.reject("FAILSAFE_ACTIVE", "Manual control is locked while the junction is in fail-safe", detail);
  if (s.mode === "EMERGENCY")
    return ctx.reject("EMERGENCY_ACTIVE", "Emergency preemption has priority over manual control", detail);
  const ttl = i.ttlMs ?? s.config.manual_override_ttl_ms;
  const phase = PHASE_OF[i.direction];
  const previous = s.manual;
  s.manual = { direction: i.direction, phase, operatorId: i.operatorId ?? null, expiresAt: ctx.now + ttl };
  s.mode = "MANUAL";
  ctx.outcome = "ACCEPTED";
  if (previous)
    ctx.log({
      type: "MANUAL_OVERRIDE_SUPERSEDED",
      direction: previous.direction,
      detail: {
        previous_operator: previous.operatorId,
        previous_direction: previous.direction,
        replaced_by: i.operatorId ?? null,
      },
    });
  ctx.log({
    type: "MANUAL_OVERRIDE_ACCEPTED",
    direction: i.direction,
    detail: { phase, ttl_ms: ttl, operator_id: i.operatorId ?? null, expires_at: s.manual.expiresAt },
  });
  beginChange(ctx, phase, "MANUAL");
}

function onReturnToAutomatic(ctx: Ctx, i: Extract<Input, { type: "RETURN_TO_AUTOMATIC" }>) {
  const s = ctx.s;
  const detail = { command: i.type, operator_id: i.operatorId ?? null };
  if (s.mode === "DEGRADED")
    return ctx.reject("FAILSAFE_ACTIVE", "Fail-safe clears itself once the controller confirms all-red", detail);
  if (s.mode === "EMERGENCY") {
    if (!s.manual) {
      ctx.outcome = "NOOP";
      ctx.log({ type: "RETURN_TO_AUTOMATIC_NOOP", detail: { ...detail, note: "emergency continues; returns to automatic when it ends" } });
      return;
    }
    s.manual = null;
    ctx.outcome = "ACCEPTED";
    ctx.log({ type: "MANUAL_OVERRIDE_CANCELLED", detail: { ...detail, note: "suspended override dropped; emergency continues" } });
    return;
  }
  if (s.mode === "AUTOMATIC") {
    ctx.outcome = "NOOP";
    ctx.log({ type: "RETURN_TO_AUTOMATIC_NOOP", detail });
    return;
  }
  s.manual = null;
  s.mode = "AUTOMATIC";
  ctx.outcome = "ACCEPTED";
  ctx.log({ type: "RETURN_TO_AUTOMATIC", detail });
}

/* --------------------------------------------------------------- controller */

function onControllerResponse(ctx: Ctx, i: Extract<Input, { type: "CONTROLLER_RESPONSE" }>) {
  const s = ctx.s;
  const p = s.controller.pending;
  if (!p || p.id !== i.commandId) {
    ctx.outcome = "STALE";
    ctx.log({
      type: "STALE_CONTROLLER_RESPONSE",
      commandId: i.commandId,
      detail: { result: i.result, pending_command_id: p?.id ?? null },
    });
    return;
  }
  s.controller.pending = null;
  s.controller.lastResponseAt = ctx.now;
  if (i.result !== "ACK") {
    ctx.commandUpdates.push({ commandId: p.id, status: i.result === "NACK" ? "NACKED" : "OFFLINE" });
    s.controller.status = i.result === "OFFLINE" ? "OFFLINE" : "ONLINE";
    ctx.log({ type: `CONTROLLER_${i.result}`, commandId: p.id, detail: { stage: p.stage, latency_ms: ctx.now - p.sentAt } });
    enterFailsafe(ctx, i.result === "NACK" ? "CONTROLLER_NACK" : "CONTROLLER_OFFLINE", { command_id: p.id });
    return;
  }
  const reported = i.reported ?? p.signals;
  s.controller.status = "ONLINE";
  s.actual = reported;
  ctx.commandUpdates.push({ commandId: p.id, status: "ACKED" });
  if (!sameSignals(reported, p.signals)) {
    ctx.log({
      type: "SIGNAL_MISMATCH",
      commandId: p.id,
      detail: { commanded: p.signals, reported, conflicting_greens_reported: hasConflictingGreens(reported) },
    });
    enterFailsafe(ctx, "SIGNAL_MISMATCH", { command_id: p.id });
    return;
  }
  ctx.log({ type: "CONTROLLER_ACK", commandId: p.id, detail: { stage: p.stage, latency_ms: ctx.now - p.sentAt } });
  onConfirmed(ctx, p.stage);
}

/* --------------------------------------------------------------------- tick */

function onTick(ctx: Ctx) {
  const s = ctx.s;
  const c = s.config;
  const p = s.controller.pending;
  if (p && ctx.now - p.sentAt >= c.ack_timeout_ms) {
    s.controller.pending = null;
    s.controller.status = "UNKNOWN";
    ctx.commandUpdates.push({ commandId: p.id, status: "TIMED_OUT" });
    ctx.log({ type: "CONTROLLER_TIMEOUT", commandId: p.id, detail: { stage: p.stage, waited_ms: ctx.now - p.sentAt } });
    enterFailsafe(ctx, "ACK_TIMEOUT", { command_id: p.id });
  }

  if (s.mode === "DEGRADED" && s.failsafe?.retryAt != null && !s.controller.pending && ctx.now >= s.failsafe.retryAt) {
    s.failsafe.retryAt = null;
    send(ctx, allRed(), "FAILSAFE_RETRY");
  }

  if (s.manual && ctx.now >= s.manual.expiresAt) {
    ctx.log({ type: "MANUAL_OVERRIDE_EXPIRED", direction: s.manual.direction, detail: { operator_id: s.manual.operatorId, while_mode: s.mode } });
    s.manual = null;
    if (s.mode === "MANUAL") s.mode = "AUTOMATIC";
  }

  const e = s.emergency.active;
  if (s.mode === "EMERGENCY" && e?.holdUntil != null && ctx.now >= e.holdUntil) {
    ctx.log({ type: "EMERGENCY_MAX_HOLD_REACHED", direction: e.direction, vehicleId: e.vehicleId, detail: { max_hold_ms: c.max_emergency_hold_ms } });
    endEmergency(ctx, "MAX_HOLD");
  }

  advanceStage(ctx);
  schedule(ctx);

  for (const [id, d] of Object.entries(s.departed))
    if (ctx.now - d.at > c.departed_retention_ms) delete s.departed[id];
}

/* ----------------------------------------------------------------- recover */

/** Process start: actual signals are unknown, so force a confirmed all-red before anything else. */
function onRecover(ctx: Ctx) {
  const s = ctx.s;
  const before = { mode: s.mode, stage: s.stage, active_phase: s.activePhase, next_phase: s.nextPhase };
  if (s.controller.pending) {
    ctx.commandUpdates.push({ commandId: s.controller.pending.id, status: "ABANDONED" });
    s.controller.pending = null;
  }
  if (s.emergency.active) {
    const { vehicleId, direction, arrivedAt } = s.emergency.active;
    s.emergency.queue.unshift({ vehicleId, direction, arrivedAt });
    s.emergency.active = null;
  }
  // Emergency entries whose vehicle is gone are dropped; a restart must not resurrect them.
  s.emergency.queue = s.emergency.queue.filter((q) => s.vehicles[q.vehicleId]?.type === "EMERGENCY");
  const reason = s.failsafe?.reason === "COMMISSIONING" ? "COMMISSIONING" : "PROCESS_RESTART";
  s.mode = "DEGRADED";
  s.stage = "ALL_RED";
  s.stageEndsAt = null;
  s.nextPhase = null;
  s.greenSince = null;
  s.controller.status = "UNKNOWN";
  s.failsafe = { reason, since: ctx.now, retries: 0, retryAt: null };
  ctx.log({
    type: "RECOVERY_STARTED",
    detail: { reason, previous: before, vehicles_present: Object.keys(s.vehicles).length, manual_kept: s.manual !== null },
  });
  send(ctx, allRed(), "RECOVERY");
}

/* ------------------------------------------------------------------- decide */

export function decide(prev: JunctionState, input: Input, now: number): Decision {
  const s = structuredClone(prev);
  const ctx = new Ctx(s, now);

  switch (input.type) {
    case "VEHICLE_ARRIVED":
    case "VEHICLE_CLEARED":
      if (!s.config.approaches.includes(input.direction)) {
        ctx.reject(
          "UNKNOWN_APPROACH",
          `${s.config.name} has no ${input.direction} approach`,
          { event: input.type, vehicle_id: input.vehicleId, direction: input.direction },
          "TELEMETRY_REJECTED",
        );
        break;
      }
      if (input.type === "VEHICLE_ARRIVED") onArrival(ctx, input);
      else onCleared(ctx, input);
      break;
    case "MANUAL_GREEN_REQUEST":
      onManual(ctx, input);
      break;
    case "RETURN_TO_AUTOMATIC":
      onReturnToAutomatic(ctx, input);
      break;
    case "CONTROLLER_RESPONSE":
      onControllerResponse(ctx, input);
      break;
    case "TICK":
      onTick(ctx);
      break;
    case "RECOVER":
      onRecover(ctx);
      break;
  }

  s.queues = countQueues(s.vehicles);
  assertSafe(prev, s);

  const changed =
    ctx.audit.length > 0 ||
    ctx.effects.length > 0 ||
    JSON.stringify(s) !== JSON.stringify(prev);
  if (changed) s.version = prev.version + 1;

  return {
    state: changed ? s : prev,
    changed,
    outcome: ctx.outcome,
    rejection: ctx.rejection,
    modeBefore: prev.mode,
    audit: ctx.audit,
    effects: ctx.effects,
    commandUpdates: ctx.commandUpdates,
    passages: ctx.passages,
  };
}

/** Directions whose desired and actual aspects differ right now. */
export const unsyncedApproaches = (s: JunctionState): Direction[] =>
  DIRECTIONS.filter((d) => s.desired[d] !== s.actual[d]);

import {
  DIRECTIONS,
  PHASE_OF,
  type JunctionState,
  type Signal,
  type Signals,
} from "./model.js";

export class SafetyViolation extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "SafetyViolation";
  }
}

export const hasConflictingGreens = (signals: Signals): boolean =>
  DIRECTIONS.some((d) => PHASE_OF[d] === "NS" && signals[d] === "GREEN") &&
  DIRECTIONS.some((d) => PHASE_OF[d] === "EW" && signals[d] === "GREEN");

export const sameSignals = (a: Signals, b: Signals): boolean =>
  DIRECTIONS.every((d) => a[d] === b[d]);

/** Legal next commanded aspect for one approach. GREEN may only drop to RED on a fail-safe. */
const ALLOWED: Record<Signal, Signal[]> = {
  GREEN: ["GREEN", "YELLOW"],
  YELLOW: ["YELLOW", "RED"],
  RED: ["RED", "GREEN"],
};

/**
 * Final guard on every decision. It checks the *commanded* (desired) signals,
 * because those are what this system controls. If any rule fails, the decision
 * is thrown away and the previous safe state is kept (fail closed).
 */
export function assertSafe(prev: JunctionState, next: JunctionState): void {
  const fail = (code: string, message: string): never => {
    throw new SafetyViolation(code, message);
  };
  const d = next.desired;

  if (hasConflictingGreens(d))
    fail("CONFLICTING_GREENS", "NS and EW approaches commanded green together");

  if (next.stage === "ALL_RED" && DIRECTIONS.some((x) => d[x] !== "RED"))
    fail("ALL_RED_NOT_RED", "ALL_RED stage must command every approach red");

  if (next.stage === "YELLOW" && DIRECTIONS.some((x) => d[x] === "GREEN"))
    fail("GREEN_DURING_YELLOW", "No approach may be green during clearance");

  for (const x of DIRECTIONS) {
    if (!next.config.approaches.includes(x) && d[x] !== "RED")
      fail("ABSENT_APPROACH_LIT", `${x} has no approach and must stay red`);

    const from = prev.desired[x];
    const to = d[x];
    if (from === to) continue;
    const failsafeDrop =
      from === "GREEN" && to === "RED" && next.mode === "DEGRADED";
    if (!ALLOWED[from].includes(to) && !failsafeDrop)
      fail(
        "ILLEGAL_SIGNAL_TRANSITION",
        `${x} ${from} -> ${to} skips the clearance sequence`,
      );
    if (from === "RED" && to === "GREEN" && prev.stage !== "ALL_RED")
      fail(
        "GREEN_WITHOUT_ALL_RED",
        `${x} turned green without an all-red clearance first`,
      );
  }

  if (
    next.activePhase !== prev.activePhase &&
    !(prev.stage === "ALL_RED" && next.stage === "GREEN")
  )
    fail("PHASE_SWITCH_OUTSIDE_ALL_RED", "Phase may only change after ALL_RED");

  if (DIRECTIONS.some((x) => next.queues[x] < 0))
    fail("NEGATIVE_QUEUE", "Queue count below zero");
}

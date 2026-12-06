/**
 * Domain model for the bay interlock. Pure data and constants: no I/O, no framework.
 */
export const DIRECTIONS = ["NORTH", "SOUTH", "EAST", "WEST"] as const;
export type Direction = (typeof DIRECTIONS)[number];

export const VEHICLE_TYPES = [
  "EMERGENCY",
  "TRUCK",
  "FORKLIFT",
  "EMPLOYEE_VEHICLE",
] as const;
export type VehicleType = (typeof VEHICLE_TYPES)[number];

export const MODES = ["AUTOMATIC", "MANUAL", "EMERGENCY", "DEGRADED"] as const;
export type Mode = (typeof MODES)[number];

export type Signal = "RED" | "YELLOW" | "GREEN";
export type Signals = Record<Direction, Signal>;

/** The two conflict groups. NS and EW are fixed by geometry and may never be green together. */
export type Phase = "NS" | "EW";
export const PHASES: readonly Phase[] = ["NS", "EW"];
export const PHASE_OF: Record<Direction, Phase> = {
  NORTH: "NS",
  SOUTH: "NS",
  EAST: "EW",
  WEST: "EW",
};

export type Stage = "GREEN" | "YELLOW" | "ALL_RED";
export type ControllerStatus = "ONLINE" | "OFFLINE" | "UNKNOWN";
export type ControllerResult = "ACK" | "NACK" | "OFFLINE";
export type CommandStatus =
  | "SENT"
  | "ACKED"
  | "NACKED"
  | "OFFLINE"
  | "TIMED_OUT"
  | "SUPERSEDED"
  | "ABANDONED";

/** Base priority per vehicle class: EMERGENCY > TRUCK > FORKLIFT > EMPLOYEE_VEHICLE. */
export const PRIORITY: Record<VehicleType, number> = {
  EMERGENCY: 100,
  TRUCK: 30,
  FORKLIFT: 20,
  EMPLOYEE_VEHICLE: 10,
};

export interface Weights {
  /** points per queued vehicle */
  queue: number;
  /** multiplier on the summed class priority */
  priority: number;
  /** points per second the oldest vehicle has waited */
  wait_per_s: number;
  /** the challenger must beat the active phase by this margin */
  hysteresis: number;
  /** flat bonus once the oldest vehicle waits past starvation_after_ms */
  starvation_bonus: number;
  starvation_after_ms: number;
}

export interface JunctionConfig {
  id: string;
  name: string;
  /** Approaches physically present. A T-junction omits one. */
  approaches: Direction[];
  yellow_ms: number;
  all_red_ms: number;
  min_green_ms: number;
  max_green_ms: number;
  manual_override_ttl_ms: number;
  ack_timeout_ms: number;
  max_emergency_hold_ms: number;
  /** how long a departed vehicle's last sequence_no is remembered to reject late duplicates */
  departed_retention_ms: number;
  weights: Weights;
}

export const DEFAULT_WEIGHTS: Weights = {
  queue: 10,
  priority: 1,
  wait_per_s: 0.5,
  hysteresis: 10,
  starvation_bonus: 1000,
  starvation_after_ms: 90_000,
};

export const DEFAULT_TIMING = {
  yellow_ms: 5_000,
  all_red_ms: 2_000,
  min_green_ms: 10_000,
  max_green_ms: 60_000,
  manual_override_ttl_ms: 30_000,
  ack_timeout_ms: 5_000,
  max_emergency_hold_ms: 120_000,
  departed_retention_ms: 15 * 60_000,
} as const;

export type ConfigInput = Pick<JunctionConfig, "id" | "name"> &
  Partial<Omit<JunctionConfig, "id" | "name" | "weights">> & {
    weights?: Partial<Weights>;
  };

export function resolveConfig(input: ConfigInput): JunctionConfig {
  return {
    ...DEFAULT_TIMING,
    approaches: [...DIRECTIONS],
    ...input,
    weights: { ...DEFAULT_WEIGHTS, ...input.weights },
  };
}

export interface PresentVehicle {
  direction: Direction;
  type: VehicleType;
  sequence: number;
  arrivedAt: number;
}

export interface DepartedVehicle {
  sequence: number;
  at: number;
}

export interface PendingCommand {
  id: string;
  stage: Stage;
  signals: Signals;
  sentAt: number;
}

export interface EmergencyRequest {
  vehicleId: string;
  direction: Direction;
  arrivedAt: number;
}

export interface JunctionState {
  config: JunctionConfig;
  /** increments once per committed decision; used for optimistic locking */
  version: number;
  mode: Mode;
  stage: Stage;
  activePhase: Phase;
  nextPhase: Phase | null;
  /** end of the current stage timer; null while waiting for controller confirmation */
  stageEndsAt: number | null;
  /** when the current green was confirmed by the controller */
  greenSince: number | null;
  /** what we commanded */
  desired: Signals;
  /** what the controller confirmed it is showing */
  actual: Signals;
  controller: {
    status: ControllerStatus;
    pending: PendingCommand | null;
    lastResponseAt: number | null;
    commandSeq: number;
  };
  failsafe: {
    reason: string;
    since: number;
    retries: number;
    retryAt: number | null;
  } | null;
  manual: {
    direction: Direction;
    phase: Phase;
    operatorId: string | null;
    expiresAt: number;
  } | null;
  emergency: {
    active: (EmergencyRequest & { since: number; holdUntil: number | null }) | null;
    queue: EmergencyRequest[];
  };
  vehicles: Record<string, PresentVehicle>;
  departed: Record<string, DepartedVehicle>;
  /** derived from vehicles after every decision, so it can never drift or go negative */
  queues: Record<Direction, number>;
}

export const allRed = (): Signals => ({
  NORTH: "RED",
  SOUTH: "RED",
  EAST: "RED",
  WEST: "RED",
});

export const opposite = (p: Phase): Phase => (p === "NS" ? "EW" : "NS");

export function countQueues(
  vehicles: Record<string, PresentVehicle>,
): Record<Direction, number> {
  const q = { NORTH: 0, SOUTH: 0, EAST: 0, WEST: 0 };
  for (const v of Object.values(vehicles)) q[v.direction]++;
  return q;
}

/**
 * A brand-new junction starts in fail-safe all-red with the controller state unknown.
 * Boot runs RECOVER, which commands all-red; the first ACK commissions the junction.
 */
export function createState(input: ConfigInput | JunctionConfig): JunctionState {
  const config = resolveConfig(input);
  return {
    config,
    version: 0,
    mode: "DEGRADED",
    stage: "ALL_RED",
    activePhase: "NS",
    nextPhase: null,
    stageEndsAt: null,
    greenSince: null,
    desired: allRed(),
    actual: allRed(),
    controller: {
      status: "UNKNOWN",
      pending: null,
      lastResponseAt: null,
      commandSeq: 0,
    },
    failsafe: { reason: "COMMISSIONING", since: 0, retries: 0, retryAt: null },
    manual: null,
    emergency: { active: null, queue: [] },
    vehicles: {},
    departed: {},
    queues: { NORTH: 0, SOUTH: 0, EAST: 0, WEST: 0 },
  };
}

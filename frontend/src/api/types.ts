/** Mirrors the backend's public JSON (backend/src/http/view.ts). */
export const DIRECTIONS = ["NORTH", "SOUTH", "EAST", "WEST"] as const;
export type Direction = (typeof DIRECTIONS)[number];
export const VEHICLE_TYPES = ["TRUCK", "FORKLIFT", "EMPLOYEE_VEHICLE", "EMERGENCY"] as const;
export type VehicleType = (typeof VEHICLE_TYPES)[number];
export const MODES = ["AUTOMATIC", "MANUAL", "EMERGENCY", "DEGRADED"] as const;
export type Mode = (typeof MODES)[number];
export type Signal = "RED" | "YELLOW" | "GREEN";
export type Signals = Record<Direction, Signal>;
export type Phase = "NS" | "EW";
export type Stage = "GREEN" | "YELLOW" | "ALL_RED";
export const PLC_MODES = ["AUTO_ACK", "DELAYED_ACK", "NACK", "OFFLINE", "STUCK", "MANUAL"] as const;
export type PlcMode = (typeof PLC_MODES)[number];

export const PHASE_OF: Record<Direction, Phase> = { NORTH: "NS", SOUTH: "NS", EAST: "EW", WEST: "EW" };

export interface SimulatorProfile {
  mode: PlcMode;
  latency_ms: number;
  delay_ms: number;
}

export interface PhaseScore {
  phase: Phase;
  vehicles: number;
  priority: number;
  oldest_wait_ms: number;
  starving: boolean;
  terms: { queue: number; priority: number; wait: number; starvation: number };
  total: number;
}

export interface JunctionConfig {
  id: string;
  name: string;
  approaches: Direction[];
  yellow_ms: number;
  all_red_ms: number;
  min_green_ms: number;
  max_green_ms: number;
  manual_override_ttl_ms: number;
  ack_timeout_ms: number;
  max_emergency_hold_ms: number;
  weights: {
    queue: number;
    priority: number;
    wait_per_s: number;
    hysteresis: number;
    starvation_bonus: number;
    starvation_after_ms: number;
  };
}

export interface PresentVehicle {
  vehicle_id: string;
  direction: Direction;
  vehicle_type: VehicleType;
  sequence_no: number;
  arrived_at: number;
  wait_ms: number;
}

export interface PendingCommand {
  command_id: string;
  stage: Stage;
  signals: Signals;
  sent_at: number;
  timeout_at: number;
}

export interface Junction {
  id: string;
  name: string;
  version: number;
  mode: Mode;
  stage: Stage;
  active_phase: Phase;
  next_phase: Phase | null;
  stage_ends_at: number | null;
  green_since: number | null;
  desired_signals: Signals;
  actual_signals: Signals;
  unsynced_approaches: Direction[];
  queues: Record<Direction, number>;
  vehicles: PresentVehicle[];
  controller: {
    status: "ONLINE" | "OFFLINE" | "UNKNOWN";
    pending_command: PendingCommand | null;
    last_response_at: number | null;
    simulator: SimulatorProfile;
  };
  failsafe: { reason: string; since: number; retries: number; retry_at: number | null } | null;
  manual: {
    direction: Direction;
    phase: Phase;
    operator_id: string | null;
    expires_at: number;
    suspended: boolean;
  } | null;
  emergency: {
    active: { vehicle_id: string; direction: Direction; since: number; hold_until: number | null } | null;
    queue: Array<{ vehicle_id: string; direction: Direction; arrived_at: number }>;
  };
  scores: Record<Phase, PhaseScore>;
  config: JunctionConfig;
  server_time: number;
}

export interface AuditRow {
  id: number;
  ts: number;
  state_version: number;
  event_type: string;
  direction: Direction | null;
  vehicle_id: string | null;
  command_id: string | null;
  mode_before: Mode;
  mode_after: Mode;
  payload: Record<string, unknown>;
  hash: string;
}

export interface HistoryPage {
  items: AuditRow[];
  next_cursor: number | null;
}

export interface ControllerCommand {
  command_id: string;
  stage: Stage;
  signals: Signals;
  reason: string;
  status: "SENT" | "ACKED" | "NACKED" | "OFFLINE" | "TIMED_OUT" | "SUPERSEDED" | "ABANDONED";
  sent_at: number;
  resolved_at: number | null;
  latency_ms: number | null;
}

export interface ControllerInfo {
  status: string;
  simulator: SimulatorProfile;
  outputs: Signals;
  pending_command: PendingCommand | null;
  recent_commands: ControllerCommand[];
}

export interface Stats {
  window_ms: number;
  by_direction: Array<{ direction: Direction; passed: number; avg_wait_ms: number | null; max_wait_ms: number | null }>;
  by_vehicle_type: Array<{ vehicle_type: VehicleType; passed: number; avg_wait_ms: number }>;
  controller_commands: Array<{ status: string; count: number; avg_latency_ms: number | null }>;
  telemetry_outcomes: Array<{ outcome: string; count: number }>;
  events: Record<string, number>;
}

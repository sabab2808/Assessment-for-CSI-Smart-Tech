import type {
  AuditEntry,
  ControllerResult,
  Decision,
  Direction,
  JunctionState,
  Mode,
  SendSignals,
  Signals,
  VehicleType,
} from "../domain/engine.js";

/** How the simulated PLC answers commands. MANUAL leaves answering to the operator. */
export const PLC_MODES = [
  "AUTO_ACK",
  "DELAYED_ACK",
  "NACK",
  "OFFLINE",
  "STUCK",
  "MANUAL",
] as const;
export type PlcMode = (typeof PLC_MODES)[number];

export interface ControllerProfile {
  mode: PlcMode;
  /** normal round-trip before a response */
  latency_ms: number;
  /** response time in DELAYED_ACK mode */
  delay_ms: number;
}

export const DEFAULT_PROFILE: ControllerProfile = {
  mode: "AUTO_ACK",
  latency_ms: 300,
  delay_ms: 2_500,
};

export type ControllerResponse = (
  junctionId: string,
  commandId: string,
  result: ControllerResult,
  reported?: Signals,
) => void;

/** Outbound port to the signal hardware. Commands are fire-and-forget; answers come back as inputs. */
export interface ControllerPort {
  dispatch(junctionId: string, command: SendSignals): void;
  close(): void;
}

export interface TelemetryRecord {
  eventId: string;
  eventType: "VEHICLE_ARRIVED" | "VEHICLE_CLEARED";
  vehicleId: string;
  vehicleType: VehicleType;
  direction: Direction;
  sequence: number;
  eventTs: number;
}

export interface OperatorCommandRecord {
  commandId: string;
  type: "MANUAL_GREEN_REQUEST" | "RETURN_TO_AUTOMATIC";
  direction: Direction | null;
  ttlMs: number | null;
  operatorId: string | null;
}

export interface CommitMeta {
  telemetry?: TelemetryRecord;
  command?: OperatorCommandRecord;
}

/* ------------------------------------------------------------------ storage */

/** Another writer changed the junction since this one read it (optimistic version check). */
export class VersionConflict extends Error {
  constructor(junctionId: string) {
    super(`State of ${junctionId} changed underneath this writer`);
    this.name = "VersionConflict";
  }
}

export interface HistoryFilter {
  event_type?: string[];
  direction?: string;
  mode?: string;
  vehicle_id?: string;
  from?: number;
  to?: number;
  cursor?: number;
  limit: number;
}

export interface AuditRow {
  id: number;
  ts: number;
  state_version: number;
  event_type: string;
  direction: string | null;
  vehicle_id: string | null;
  command_id: string | null;
  mode_before: Mode;
  mode_after: Mode;
  payload: Record<string, unknown>;
  hash: string;
}

export interface SeenTelemetry {
  event_id: string;
  junction_id: string;
  outcome: string;
  received_at: number;
}

export interface SeenCommand {
  command_id: string;
  junction_id: string;
  type: string;
  status: string;
  reason: string | null;
  received_at: number;
}

export interface CommandLogRow {
  command_id: string;
  stage: string;
  signals: Signals;
  reason: string;
  status: string;
  sent_at: number;
  resolved_at: number | null;
  latency_ms: number | null;
}

/** Audit event types counted in JunctionStats.events. */
export const STATS_EVENT_TYPES = [
  "PHASE_CHANGE_STARTED",
  "FAILSAFE_ENTERED",
  "EMERGENCY_PREEMPTION_STARTED",
  "MANUAL_OVERRIDE_ACCEPTED",
  "COMMAND_REJECTED",
  "TELEMETRY_STALE",
  "LATE_ARRIVAL_IGNORED",
  "CONTROLLER_TIMEOUT",
  "SIGNAL_MISMATCH",
] as const;

export interface JunctionStats {
  by_direction: Array<{ direction: Direction; passed: number; avg_wait_ms: number | null; max_wait_ms: number | null }>;
  by_vehicle_type: Array<{ vehicle_type: VehicleType; passed: number; avg_wait_ms: number | null }>;
  controller_commands: Array<{ status: string; count: number; avg_latency_ms: number | null }>;
  telemetry_outcomes: Array<{ outcome: string; count: number }>;
  events: Record<string, number>;
}

/**
 * Durable storage for junctions, idempotency keys, controller commands, passages and the audit log.
 * The server uses SQLite (infra/store.ts); the in-browser demo uses an in-memory implementation
 * (infra/memory-store.ts). Both must give the same answers: the contract is tested against each.
 *
 * commit() is all-or-nothing. It returns false when the input's idempotency key was already used,
 * and throws VersionConflict when the stored version is not prev.version; in both cases nothing is written.
 */
export interface StorePort {
  createJunction(state: JunctionState, profile: ControllerProfile, now: number): void;
  junctionExists(id: string): boolean;
  loadJunctions(): JunctionState[];
  loadJunction(id: string): JunctionState | null;

  findTelemetry(eventId: string): SeenTelemetry | undefined;
  findOperatorCommand(commandId: string): SeenCommand | undefined;

  commit(prev: JunctionState, d: Decision, now: number, meta?: CommitMeta): boolean;
  /** Audit outside a decision, e.g. a blocked safety violation. */
  appendAudit(junctionId: string, now: number, version: number, mode: Mode, entries: AuditEntry[]): void;

  history(junctionId: string, f: HistoryFilter): { items: AuditRow[]; next_cursor: number | null };
  historyFacets(junctionId: string): { event_types: Array<{ event_type: string; count: number }>; total: number };
  /** Recompute the hash chain. Any edited, inserted or removed row breaks it. */
  verifyAudit(junctionId: string): { valid: boolean; checked: number; first_invalid_id: number | null };

  getProfile(junctionId: string): ControllerProfile | null;
  setProfile(junctionId: string, p: ControllerProfile, now: number): void;
  controllerCommands(junctionId: string, limit: number): CommandLogRow[];

  stats(junctionId: string, since: number): JunctionStats;
}

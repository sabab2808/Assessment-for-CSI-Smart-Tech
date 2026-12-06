import type {
  ControllerResult,
  Direction,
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

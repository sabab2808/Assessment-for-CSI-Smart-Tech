import { z } from "zod";
import {
  DIRECTIONS,
  MODES,
  PHASE_OF,
  VEHICLE_TYPES,
} from "../domain/engine.js";
import { PLC_MODES } from "../application/ports.js";

export const direction = z.enum(DIRECTIONS);

const epochOrIso = z.union([
  z.number().int().nonnegative(),
  z
    .string()
    .datetime({ offset: true })
    .transform((s) => Date.parse(s)),
]);

export const telemetryEvent = z
  .object({
    event_id: z.string().trim().min(1).max(128),
    junction_id: z.string().trim().min(1).max(64),
    event_type: z.enum(["VEHICLE_ARRIVED", "VEHICLE_CLEARED"]),
    vehicle_id: z.string().trim().min(1).max(128),
    vehicle_type: z.enum(VEHICLE_TYPES),
    direction,
    sequence_no: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    timestamp: epochOrIso,
  })
  .strict();
export type TelemetryEvent = z.infer<typeof telemetryEvent>;

export const telemetryBody = z.union([
  telemetryEvent,
  z.array(telemetryEvent).min(1).max(100),
]);

export const operatorCommand = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("MANUAL_GREEN_REQUEST"),
      direction,
      ttl_ms: z.number().int().min(5_000).max(600_000).optional(),
      operator_id: z.string().trim().min(1).max(64).optional(),
      command_id: z.string().trim().min(1).max(128).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("RETURN_TO_AUTOMATIC"),
      operator_id: z.string().trim().min(1).max(64).optional(),
      command_id: z.string().trim().min(1).max(128).optional(),
    })
    .strict(),
]);

const signals = z
  .object({
    NORTH: z.enum(["RED", "YELLOW", "GREEN"]),
    SOUTH: z.enum(["RED", "YELLOW", "GREEN"]),
    EAST: z.enum(["RED", "YELLOW", "GREEN"]),
    WEST: z.enum(["RED", "YELLOW", "GREEN"]),
  })
  .strict();

export const controllerAck = z
  .object({
    junction_id: z.string().trim().min(1),
    command_id: z.string().trim().min(1),
    result: z.enum(["ACK", "NACK", "OFFLINE", "DELAYED_ACK"]),
    delay_ms: z.number().int().min(0).max(600_000).optional(),
    actual_signals: signals.optional(),
  })
  .strict();

export const controllerProfile = z
  .object({
    mode: z.enum(PLC_MODES),
    latency_ms: z.number().int().min(0).max(10_000).default(300),
    delay_ms: z.number().int().min(0).max(60_000).default(2_500),
  })
  .strict();

/**
 * Timing floors come from the safety spec: yellow >= 5 s and all-red >= 2 s.
 * Longer is allowed, shorter never is.
 */
export const createJunction = z
  .object({
    id: z
      .string()
      .regex(/^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/, "lowercase letters, digits and dashes, 3-40 chars"),
    name: z.string().trim().min(1).max(60),
    approaches: z.array(direction).min(2).max(4).optional(),
    yellow_ms: z.number().int().min(5_000).max(15_000).optional(),
    all_red_ms: z.number().int().min(2_000).max(15_000).optional(),
    min_green_ms: z.number().int().min(3_000).max(120_000).optional(),
    max_green_ms: z.number().int().min(5_000).max(600_000).optional(),
    manual_override_ttl_ms: z.number().int().min(5_000).max(600_000).optional(),
    ack_timeout_ms: z.number().int().min(500).max(30_000).optional(),
    max_emergency_hold_ms: z.number().int().min(10_000).max(600_000).optional(),
    weights: z
      .object({
        queue: z.number().min(0).max(1_000),
        priority: z.number().min(0).max(100),
        wait_per_s: z.number().min(0).max(100),
        hysteresis: z.number().min(0).max(10_000),
        starvation_bonus: z.number().min(0).max(100_000),
        starvation_after_ms: z.number().int().min(5_000).max(3_600_000),
      })
      .partial()
      .strict()
      .optional(),
    controller: controllerProfile.optional(),
  })
  .strict()
  .refine((x) => (x.max_green_ms ?? 60_000) >= (x.min_green_ms ?? 10_000), {
    message: "max_green_ms must be at least min_green_ms",
    path: ["max_green_ms"],
  })
  .refine((x) => !x.approaches || new Set(x.approaches).size === x.approaches.length, {
    message: "approaches must not repeat",
    path: ["approaches"],
  })
  .refine(
    (x) =>
      !x.approaches ||
      (x.approaches.some((d) => PHASE_OF[d] === "NS") && x.approaches.some((d) => PHASE_OF[d] === "EW")),
    { message: "a junction needs at least one NORTH/SOUTH and one EAST/WEST approach", path: ["approaches"] },
  );

const intParam = z.coerce.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

export const historyQuery = z
  .object({
    event_type: z
      .string()
      .regex(/^[A-Z_]+(,[A-Z_]+)*$/)
      .transform((s) => s.split(","))
      .optional(),
    direction: direction.optional(),
    mode: z.enum(MODES).optional(),
    vehicle_id: z.string().max(128).optional(),
    from: intParam.optional(),
    to: intParam.optional(),
    cursor: intParam.optional(),
    limit: z.coerce.number().int().min(1).max(500).default(50),
  })
  .strict();

export const statsQuery = z
  .object({ window_ms: z.coerce.number().int().min(60_000).max(7 * 86_400_000).default(3_600_000) })
  .strict();

export const idParam = z.object({ id: z.string().min(1).max(64) });

export function zodMessage(error: z.ZodError) {
  return error.issues
    .map((i) => (i.path.length ? `${i.path.join(".")}: ${i.message}` : i.message))
    .join("; ");
}

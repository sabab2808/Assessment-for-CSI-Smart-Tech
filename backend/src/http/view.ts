import {
  phaseScores,
  unsyncedApproaches,
  type JunctionState,
} from "../domain/engine.js";
import type { ControllerProfile } from "../application/ports.js";

/** Public JSON shape of a junction. snake_case, explicit desired vs actual, plus server time for countdowns. */
export function junctionView(s: JunctionState, now: number, simulator: ControllerProfile) {
  const pending = s.controller.pending;
  return {
    id: s.config.id,
    name: s.config.name,
    version: s.version,
    mode: s.mode,
    stage: s.stage,
    active_phase: s.activePhase,
    next_phase: s.nextPhase,
    stage_ends_at: s.stageEndsAt,
    green_since: s.greenSince,
    desired_signals: s.desired,
    actual_signals: s.actual,
    unsynced_approaches: unsyncedApproaches(s),
    queues: s.queues,
    vehicles: Object.entries(s.vehicles)
      .map(([vehicle_id, v]) => ({
        vehicle_id,
        direction: v.direction,
        vehicle_type: v.type,
        sequence_no: v.sequence,
        arrived_at: v.arrivedAt,
        wait_ms: Math.max(0, now - v.arrivedAt),
      }))
      .sort((a, b) => a.arrived_at - b.arrived_at),
    controller: {
      status: s.controller.status,
      pending_command: pending
        ? {
            command_id: pending.id,
            stage: pending.stage,
            signals: pending.signals,
            sent_at: pending.sentAt,
            timeout_at: pending.sentAt + s.config.ack_timeout_ms,
          }
        : null,
      last_response_at: s.controller.lastResponseAt,
      simulator,
    },
    failsafe: s.failsafe
      ? {
          reason: s.failsafe.reason,
          since: s.failsafe.since,
          retries: s.failsafe.retries,
          retry_at: s.failsafe.retryAt,
        }
      : null,
    manual: s.manual
      ? {
          direction: s.manual.direction,
          phase: s.manual.phase,
          operator_id: s.manual.operatorId,
          expires_at: s.manual.expiresAt,
          suspended: s.mode !== "MANUAL",
        }
      : null,
    emergency: {
      active: s.emergency.active
        ? {
            vehicle_id: s.emergency.active.vehicleId,
            direction: s.emergency.active.direction,
            since: s.emergency.active.since,
            hold_until: s.emergency.active.holdUntil,
          }
        : null,
      queue: s.emergency.queue.map((e) => ({
        vehicle_id: e.vehicleId,
        direction: e.direction,
        arrived_at: e.arrivedAt,
      })),
    },
    scores: phaseScores(s, now),
    config: s.config,
    server_time: now,
  };
}

export type JunctionView = ReturnType<typeof junctionView>;

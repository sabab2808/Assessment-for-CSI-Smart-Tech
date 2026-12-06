import { allRed, type SendSignals, type Signals } from "../domain/engine.js";
import {
  DEFAULT_PROFILE,
  type ControllerPort,
  type ControllerProfile,
  type ControllerResponse,
} from "../application/ports.js";

/**
 * Stand-in for the physical signal controller (PLC). It keeps its own idea of
 * which lamps are lit and answers each command according to the junction's
 * profile. Answers are asynchronous, so the engine sees the same timing
 * problems it would see from real hardware.
 *
 *  AUTO_ACK     apply and ACK after latency_ms
 *  DELAYED_ACK  apply and ACK after delay_ms (longer than ack_timeout_ms -> timeout)
 *  NACK         refuse every command
 *  OFFLINE      gateway reports the controller unreachable
 *  STUCK        ACK, but the outputs never change (desired/actual divergence)
 *  MANUAL       no automatic answer; the operator answers via POST /api/controller/ack
 */
export class SimulatedPlc implements ControllerPort {
  private outputs = new Map<string, Signals>();
  private timers = new Set<ReturnType<typeof setTimeout>>();
  private closed = false;

  constructor(
    private readonly profileOf: (junctionId: string) => ControllerProfile,
    private readonly respond: ControllerResponse,
  ) {}

  /** Lamps the simulated hardware is currently driving. */
  outputsOf(junctionId: string): Signals {
    return this.outputs.get(junctionId) ?? allRed();
  }

  dispatch(junctionId: string, command: SendSignals): void {
    const p = this.profileOf(junctionId) ?? DEFAULT_PROFILE;
    const later = (ms: number, fn: () => void) => {
      if (this.closed) return;
      const t = setTimeout(() => {
        this.timers.delete(t);
        if (!this.closed) fn();
      }, ms);
      (t as { unref?: () => void }).unref?.();
      this.timers.add(t);
    };
    const apply = () => {
      this.outputs.set(junctionId, { ...command.signals });
      this.respond(junctionId, command.commandId, "ACK", command.signals);
    };
    switch (p.mode) {
      case "AUTO_ACK":
        return later(p.latency_ms, apply);
      case "DELAYED_ACK":
        return later(p.delay_ms, apply);
      case "NACK":
        return later(p.latency_ms, () => this.respond(junctionId, command.commandId, "NACK"));
      case "OFFLINE":
        return later(p.latency_ms, () => this.respond(junctionId, command.commandId, "OFFLINE"));
      case "STUCK":
        return later(p.latency_ms, () =>
          this.respond(junctionId, command.commandId, "ACK", this.outputsOf(junctionId)),
        );
      case "MANUAL":
        return;
    }
  }

  /** Record an operator-supplied ACK so the simulated lamps stay consistent. */
  noteManualAck(junctionId: string, signals: Signals) {
    this.outputs.set(junctionId, { ...signals });
  }

  close(): void {
    this.closed = true;
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
  }
}

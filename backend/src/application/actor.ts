import {
  SafetyViolation,
  decide,
  type Decision,
  type Input,
  type JunctionState,
} from "../domain/engine.js";
import { VersionConflict, type InterlockStore } from "../infra/store.js";
import type { CommitMeta, ControllerPort } from "./ports.js";

export type SubmitResult =
  | { status: "processed"; decision: Decision; state: JunctionState }
  | { status: "duplicate"; state: JunctionState; original: { outcome: string; reason?: string | null } };

/**
 * One actor per junction. Every input for that junction (HTTP telemetry, operator
 * commands, controller answers, timer ticks) is queued here and handled one at a
 * time, so two events that arrive a millisecond apart can never interleave inside
 * the state machine.
 *
 * Order inside one turn: decide (pure) -> commit (one SQLite transaction) ->
 * swap in-memory state -> dispatch controller commands -> notify subscribers.
 * Commands are persisted before they are sent, so a crash never leaves a command
 * on the wire that the database doesn't know about.
 */
export class JunctionActor {
  private tail: Promise<unknown> = Promise.resolve();
  private listeners = new Set<(s: JunctionState) => void>();
  private lastNow = 0;

  constructor(
    public state: JunctionState,
    private readonly store: InterlockStore,
    private readonly controller: ControllerPort,
    /** epoch ms that never jumps (see infra/clock.ts); injected so tests can drive time */
    private readonly clock: () => number,
  ) {}

  get id() {
    return this.state.config.id;
  }

  submit(input: Input, meta: CommitMeta = {}): Promise<SubmitResult> {
    const turn = this.tail.then(() => this.handle(input, meta));
    this.tail = turn.catch(() => undefined);
    return turn;
  }

  subscribe(fn: (s: JunctionState) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private handle(input: Input, meta: CommitMeta): SubmitResult {
    // Time is read when the turn runs, not when it was queued, and never goes backwards.
    const now = Math.max(this.clock(), this.lastNow);
    this.lastNow = now;

    const seen = meta.telemetry
      ? this.store.findTelemetry(meta.telemetry.eventId)
      : meta.command
        ? this.store.findOperatorCommand(meta.command.commandId)
        : undefined;
    if (seen) return this.duplicate(seen);

    let decision: Decision;
    try {
      decision = decide(this.state, input, now);
    } catch (error) {
      if (error instanceof SafetyViolation)
        this.store.appendAudit(this.id, now, this.state.version, this.state.mode, [
          { type: "SAFETY_INTERLOCK_BLOCKED", detail: { code: error.code, message: error.message, input } },
        ]);
      throw error;
    }

    const prev = this.state;
    let committed: boolean;
    try {
      committed = this.store.commit(prev, decision, now, meta);
    } catch (error) {
      if (error instanceof VersionConflict) {
        const fresh = this.store.loadJunction(this.id);
        if (fresh) this.state = fresh;
      }
      throw error;
    }
    if (!committed) {
      const again = meta.telemetry
        ? this.store.findTelemetry(meta.telemetry.eventId)
        : this.store.findOperatorCommand(meta.command!.commandId);
      return this.duplicate(again);
    }

    this.state = decision.state;
    for (const effect of decision.effects) this.controller.dispatch(this.id, effect);
    if (decision.changed) for (const fn of this.listeners) fn(this.state);
    return { status: "processed", decision, state: this.state };
  }

  private duplicate(seen: { outcome?: string; status?: string; reason?: string | null } | undefined): SubmitResult {
    return {
      status: "duplicate",
      state: this.state,
      original: { outcome: seen?.outcome ?? seen?.status ?? "UNKNOWN", reason: seen?.reason ?? null },
    };
  }
}

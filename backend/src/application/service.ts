import {
  createState,
  type ConfigInput,
  type ControllerResult,
  type Input,
  type JunctionState,
  type Signals,
} from "../domain/engine.js";
import { SimulatedPlc } from "../infra/simulated-plc.js";
import { steadyClock } from "../infra/clock.js";
import { JunctionActor, type SubmitResult } from "./actor.js";
import {
  DEFAULT_PROFILE,
  type CommitMeta,
  type ControllerProfile,
  type StorePort,
} from "./ports.js";

export class NotFound extends Error {}
export class AlreadyExists extends Error {}

export const SEED_JUNCTION: ConfigInput = { id: "junction-a", name: "Junction A" };

/**
 * Application service: owns one actor per junction, the controller adapter and
 * the scheduler tick. The HTTP layer talks only to this class. It runs unchanged
 * on the server (SQLite store) and in the browser demo (in-memory store).
 */
export class InterlockService {
  private actors = new Map<string, JunctionActor>();
  private profiles = new Map<string, ControllerProfile>();
  private ticker: ReturnType<typeof setInterval> | null = null;
  readonly plc: SimulatedPlc;

  constructor(
    readonly store: StorePort,
    readonly clock: () => number = steadyClock(),
    private readonly onError: (e: unknown) => void = console.error,
  ) {
    this.plc = new SimulatedPlc(
      (id) => this.profile(id),
      (junctionId, commandId, result, reported) =>
        void this.controllerResponse(junctionId, commandId, result, reported).catch(this.onError),
    );
  }

  /** Load every junction and force each one through confirmed all-red before it may go green. */
  async boot(seed = true) {
    if (seed && this.store.loadJunctions().length === 0)
      this.store.createJunction(createState(SEED_JUNCTION), DEFAULT_PROFILE, this.clock());
    for (const state of this.store.loadJunctions()) {
      const actor = new JunctionActor(state, this.store, this.plc, this.clock);
      this.actors.set(actor.id, actor);
      this.profiles.set(actor.id, this.store.getProfile(actor.id) ?? DEFAULT_PROFILE);
    }
    await Promise.all([...this.actors.values()].map((a) => a.submit({ type: "RECOVER" })));
  }

  startTicker(intervalMs = 200) {
    this.ticker = setInterval(() => {
      for (const a of this.actors.values()) void a.submit({ type: "TICK" }).catch(this.onError);
    }, intervalMs);
    // Node: don't keep the process alive just for the ticker. Browsers return a number (no unref).
    (this.ticker as { unref?: () => void }).unref?.();
  }

  close() {
    if (this.ticker) clearInterval(this.ticker);
    this.plc.close();
  }

  list(): JunctionState[] {
    return [...this.actors.values()].map((a) => a.state);
  }

  actor(id: string): JunctionActor {
    const a = this.actors.get(id);
    if (!a) throw new NotFound(id);
    return a;
  }

  has(id: string) {
    return this.actors.has(id);
  }

  async create(config: ConfigInput, profile: ControllerProfile = DEFAULT_PROFILE) {
    if (this.actors.has(config.id) || this.store.junctionExists(config.id)) throw new AlreadyExists(config.id);
    const state = createState(config);
    this.store.createJunction(state, profile, this.clock());
    const actor = new JunctionActor(state, this.store, this.plc, this.clock);
    this.actors.set(actor.id, actor);
    this.profiles.set(actor.id, profile);
    await actor.submit({ type: "RECOVER" });
    return actor.state;
  }

  submit(junctionId: string, input: Input, meta?: CommitMeta): Promise<SubmitResult> {
    return this.actor(junctionId).submit(input, meta);
  }

  tick(junctionId: string) {
    return this.submit(junctionId, { type: "TICK" });
  }

  controllerResponse(junctionId: string, commandId: string, result: ControllerResult, reported?: Signals) {
    return this.submit(junctionId, { type: "CONTROLLER_RESPONSE", commandId, result, reported });
  }

  profile(junctionId: string): ControllerProfile {
    return this.profiles.get(junctionId) ?? DEFAULT_PROFILE;
  }

  setProfile(junctionId: string, profile: ControllerProfile) {
    this.actor(junctionId);
    this.store.setProfile(junctionId, profile, this.clock());
    this.profiles.set(junctionId, profile);
    return profile;
  }
}

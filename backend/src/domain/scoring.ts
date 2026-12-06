import {
  DIRECTIONS,
  PHASE_OF,
  PRIORITY,
  type Direction,
  type JunctionState,
  type Phase,
} from "./model.js";

export interface PhaseScore {
  phase: Phase;
  vehicles: number;
  priority: number;
  oldest_wait_ms: number;
  starving: boolean;
  /** individual terms, so the console can show why a phase won */
  terms: { queue: number; priority: number; wait: number; starvation: number };
  total: number;
}

export const approachesOf = (s: JunctionState, phase: Phase): Direction[] =>
  DIRECTIONS.filter(
    (d) => PHASE_OF[d] === phase && s.config.approaches.includes(d),
  );

/**
 * score(phase) = Wq * N
 *              + Wp * sum(priority of each waiting vehicle)
 *              + Ww * oldest_wait_seconds
 *              + (oldest_wait >= starvation_after ? starvation_bonus : 0)
 */
export function phaseScore(
  s: JunctionState,
  phase: Phase,
  now: number,
): PhaseScore {
  const w = s.config.weights;
  const approaches = approachesOf(s, phase);
  const waiting = Object.values(s.vehicles).filter((v) =>
    approaches.includes(v.direction),
  );
  const priority = waiting.reduce((n, v) => n + PRIORITY[v.type], 0);
  const oldest = waiting.reduce(
    (m, v) => Math.max(m, now - v.arrivedAt),
    0,
  );
  const starving = waiting.length > 0 && oldest >= w.starvation_after_ms;
  const terms = {
    queue: waiting.length * w.queue,
    priority: priority * w.priority,
    wait: (oldest / 1000) * w.wait_per_s,
    starvation: starving ? w.starvation_bonus : 0,
  };
  return {
    phase,
    vehicles: waiting.length,
    priority,
    oldest_wait_ms: oldest,
    starving,
    terms,
    total:
      Math.round(
        (terms.queue + terms.priority + terms.wait + terms.starvation) * 10,
      ) / 10,
  };
}

export function phaseScores(
  s: JunctionState,
  now: number,
): Record<Phase, PhaseScore> {
  return { NS: phaseScore(s, "NS", now), EW: phaseScore(s, "EW", now) };
}

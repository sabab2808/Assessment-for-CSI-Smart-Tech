import { DIRECTIONS, type Junction, type Phase } from "../api/types";
import { MODE_LABEL, PHASE_LABEL, duration, shortId } from "../lib/format";
import { Lamp, Meter, Panel } from "./ui";

/** One-line readout of the junction's state machine, under the plan. */
export function StatusStrip({ j, now }: { j: Junction; now: number }) {
  const p = j.controller.pending_command;
  const stageLeft = j.stage_ends_at ? j.stage_ends_at - now : null;
  const stageTotal =
    j.stage === "YELLOW" ? j.config.yellow_ms : j.stage === "ALL_RED" ? j.config.all_red_ms : j.config.min_green_ms;
  const greenFor = j.green_since ? now - j.green_since : null;
  const stageSub = p
    ? "awaiting ACK"
    : j.stage === "GREEN"
      ? greenFor !== null
        ? `${duration(greenFor)}${stageLeft !== null && stageLeft > 0 ? ` · min ${duration(stageLeft)}` : ""}`
        : ""
      : stageLeft !== null
        ? `${duration(Math.max(0, stageLeft))} left`
        : "";
  return (
    <dl className="strip">
      <div className={`cell mode-${j.mode.toLowerCase()}`}>
        <dt>Mode</dt>
        <dd>{MODE_LABEL[j.mode]}</dd>
        <dd className="sub">{j.failsafe ? j.failsafe.reason.replace(/_/g, " ").toLowerCase() : j.manual ? `${duration(j.manual.expires_at - now)} left` : " "}</dd>
      </div>
      <div className="cell">
        <dt>Stage</dt>
        <dd>{j.stage.replace("_", " ")}</dd>
        <dd className="sub">{stageSub || " "}</dd>
        {j.stage !== "GREEN" && stageLeft !== null && !p && <Meter value={stageTotal - stageLeft} max={stageTotal} />}
      </div>
      <div className="cell">
        <dt>Phase</dt>
        <dd>{PHASE_LABEL[j.active_phase]}</dd>
        <dd className="sub">{j.next_phase && j.next_phase !== j.active_phase ? `next ${PHASE_LABEL[j.next_phase]}` : " "}</dd>
      </div>
      <div className={`cell ${j.controller.status !== "ONLINE" ? "cell-alarm" : ""}`}>
        <dt>Controller</dt>
        <dd>{j.controller.status}</dd>
        <dd className="sub">{p ? `${shortId(p.command_id).replace(`${j.id}-`, "")} · ${duration(now - p.sent_at)}` : "idle"}</dd>
        {p && <Meter value={now - p.sent_at} max={j.config.ack_timeout_ms} />}
      </div>
      <div className={`cell ${j.unsynced_approaches.length ? "cell-warn" : ""}`}>
        <dt>Desired = actual</dt>
        <dd>{j.unsynced_approaches.length ? "NO" : "YES"}</dd>
        <dd className="sub">{j.unsynced_approaches.length ? j.unsynced_approaches.join(" ").toLowerCase() : "all approaches"}</dd>
      </div>
      <div className="cell">
        <dt>State</dt>
        <dd className="mono">v{j.version}</dd>
        <dd className="sub">{j.vehicles.length} present</dd>
      </div>
    </dl>
  );
}

export function SignalTable({ j, now }: { j: Junction; now: number }) {
  return (
    <table className="grid signals">
      <thead>
        <tr>
          <th>Approach</th>
          <th>Commanded</th>
          <th>Confirmed</th>
          <th className="num">Queue</th>
          <th className="num">Oldest wait</th>
        </tr>
      </thead>
      <tbody>
        {DIRECTIONS.map((d) => {
          const present = j.config.approaches.includes(d);
          const oldest = j.vehicles.filter((v) => v.direction === d).reduce((m, v) => Math.min(m, v.arrived_at), Infinity);
          const mismatch = j.desired_signals[d] !== j.actual_signals[d];
          return (
            <tr key={d} className={`${present ? "" : "row-absent"} ${mismatch ? "row-mismatch" : ""}`}>
              <th scope="row">{d}</th>
              {present ? (
                <>
                  <td>
                    <Lamp signal={j.desired_signals[d]} hollow /> {j.desired_signals[d]}
                  </td>
                  <td>
                    <Lamp signal={j.actual_signals[d]} /> {j.actual_signals[d]}
                  </td>
                  <td className="num mono">{j.queues[d]}</td>
                  <td className="num mono">{Number.isFinite(oldest) ? duration(now - oldest) : "—"}</td>
                </>
              ) : (
                <td colSpan={4} className="muted">
                  no approach
                </td>
              )}
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

export function SchedulerPanel({ j, now }: { j: Junction; now: number }) {
  const w = j.config.weights;
  // scale so the longest bar, including the active phase's hysteresis marker, fits with a little headroom
  const max = 1.04 * Math.max(40, ...(["NS", "EW"] as const).map((p) => j.scores[p].total + (p === j.active_phase ? w.hysteresis : 0)));
  const greenFor = j.green_since ? now - j.green_since : 0;
  const row = (p: Phase) => {
    const s = j.scores[p];
    const segs = [
      { k: "queue", v: s.terms.queue },
      { k: "priority", v: s.terms.priority },
      { k: "wait", v: s.terms.wait },
      { k: "starvation", v: s.terms.starvation },
    ];
    return (
      <div className={`score ${j.active_phase === p ? "score-active" : ""}`} key={p}>
        <span className="score-name">
          {PHASE_LABEL[p]} {j.active_phase === p && <span className="tag">GREEN</span>}
        </span>
        <span className="score-bar" title={`queue ${s.terms.queue} + priority ${s.terms.priority} + wait ${s.terms.wait.toFixed(1)} + starvation ${s.terms.starvation}`}>
          {segs.map((g) => (g.v > 0 ? <span key={g.k} className={`seg-${g.k}`} style={{ width: `${(g.v / max) * 100}%` }} /> : null))}
          {j.active_phase === p && w.hysteresis > 0 && (
            <span className="hyst" style={{ left: `${Math.min(1, (s.total + w.hysteresis) / max) * 100}%` }} title="active score + hysteresis" />
          )}
        </span>
        <span className="score-num mono">{s.total.toFixed(1)}</span>
        <span className="score-detail mono">
          {s.vehicles} veh · prio {s.priority} · oldest {duration(s.oldest_wait_ms)}
          {s.starving && " · STARVING"}
        </span>
      </div>
    );
  };
  return (
    <Panel title="Scheduler" meta={<span className="mono">{j.mode === "AUTOMATIC" ? "scoring active" : `paused · ${MODE_LABEL[j.mode]}`}</span>}>
      <div className="scores">{(["NS", "EW"] as const).map(row)}</div>
      <ul className="legend-keys">
        <li><i className="seg-queue" />queue ×{w.queue}</li>
        <li><i className="seg-priority" />priority ×{w.priority}</li>
        <li><i className="seg-wait" />wait {w.wait_per_s}/s</li>
        <li><i className="seg-starvation" />starvation +{w.starvation_bonus}</li>
      </ul>
      <p className="formula mono">
        score = {w.queue}·N + {w.priority}·ΣP + {w.wait_per_s}·t<sub>oldest</sub> + (t ≥ {duration(w.starvation_after_ms)} ? {w.starvation_bonus} : 0)
      </p>
      <p className="explain">
        Switches after min green ({duration(j.config.min_green_ms)}) when the waiting phase scores more than active + {w.hysteresis}, the
        active phase is empty, a vehicle starves, or max green ({duration(j.config.max_green_ms)}) runs out. Green for{" "}
        <span className="mono">{duration(greenFor)}</span>.
      </p>
    </Panel>
  );
}

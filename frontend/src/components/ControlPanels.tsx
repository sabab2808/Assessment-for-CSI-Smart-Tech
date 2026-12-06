import { useEffect, useState } from "react";
import { api } from "../api/client";
import {
  DIRECTIONS,
  PHASE_OF,
  PLC_MODES,
  VEHICLE_TYPES,
  type ControllerInfo,
  type Direction,
  type Junction,
  type PlcMode,
  type VehicleType,
} from "../api/types";
import type { ActionNote } from "../hooks/useActions";
import { useThrottledEffect } from "../hooks/useLive";
import { DIR_SHORT, PHASE_LABEL, VEHICLE_LABEL, clock, duration, shortId, signalsShort, uuid } from "../lib/format";
import { Field, Lamp, Meter, Note, Panel, Segmented } from "./ui";

type Run = <T>(key: string, fn: () => Promise<{ status: number; data: T }>, describe: (d: T, s: number) => string) => Promise<T | undefined>;

interface Common {
  j: Junction;
  now: number;
  run: Run;
  pending: Record<string, boolean>;
  notes: Record<string, ActionNote>;
  operator: string;
  onState: (j: Junction) => void;
}

/* ---------------------------------------------------------------- traffic */

export function TrafficPanel(props: Common & { ghosts: Array<{ id: string; direction: Direction; type: VehicleType }>; addGhost: (g: { id: string; direction: Direction; type: VehicleType }) => void; dropGhost: (id: string) => void }) {
  const { j, now, run, pending, notes, onState } = props;
  const [dir, setDir] = useState<Direction>(j.config.approaches[0]);
  const [type, setType] = useState<VehicleType>("TRUCK");
  useEffect(() => {
    if (!j.config.approaches.includes(dir)) setDir(j.config.approaches[0]);
  }, [j.config.approaches, dir]);

  const arrive = async () => {
    const vehicleId = `${type.slice(0, 3).toLowerCase()}-${Math.random().toString(36).slice(2, 7)}`;
    const ghostId = uuid();
    props.addGhost({ id: ghostId, direction: dir, type }); // optimistic: drawn dashed until the server confirms
    const r = await run(
      "arrive",
      () =>
        api.telemetry({
          event_id: uuid(),
          junction_id: j.id,
          event_type: "VEHICLE_ARRIVED",
          vehicle_id: vehicleId,
          vehicle_type: type,
          direction: dir,
          sequence_no: 1,
          timestamp: Date.now(),
        }),
      (d) => `${d.status} · ${d.outcome} · ${vehicleId} at ${dir}`,
    );
    if (r?.state) onState(r.state);
    props.dropGhost(ghostId);
  };

  const clear = (v: Junction["vehicles"][number]) =>
    run(
      `clear-${v.vehicle_id}`,
      () =>
        api.telemetry({
          event_id: uuid(),
          junction_id: j.id,
          event_type: "VEHICLE_CLEARED",
          vehicle_id: v.vehicle_id,
          vehicle_type: v.vehicle_type,
          direction: v.direction,
          sequence_no: v.sequence_no + 1,
          timestamp: Date.now(),
        }),
      (d) => `${d.status} · ${d.outcome} · ${v.vehicle_id} cleared`,
    ).then((r) => r?.state && onState(r.state));

  const lastClear = Object.values(notes)
    .filter((n) => n.key.startsWith("clear-"))
    .sort((a, b) => b.at - a.at)[0];

  return (
    <Panel title="Traffic simulation" meta="POST /api/telemetry/events">
      <Field label="Approach">
        <Segmented name="Approach" value={dir} options={DIRECTIONS} onChange={setDir} label={(d) => d} disabled={(d) => !j.config.approaches.includes(d)} />
      </Field>
      <Field label="Vehicle class">
        <Segmented name="Vehicle class" value={type} options={VEHICLE_TYPES} onChange={setType} label={(t) => VEHICLE_LABEL[t]} />
      </Field>
      <div className="row">
        <button className="btn btn-primary" onClick={() => void arrive()} disabled={pending.arrive}>
          {pending.arrive ? "Sending…" : `Vehicle arrives · ${dir}`}
        </button>
        {type === "EMERGENCY" && <span className="hint">Emergency arrival preempts through yellow → all-red.</span>}
      </div>
      <Note note={notes.arrive} />

      <table className="grid vehicles">
        <thead>
          <tr>
            <th>Vehicle</th>
            <th>Class</th>
            <th>App.</th>
            <th className="num">Seq</th>
            <th className="num">Wait</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {props.ghosts.map((g) => (
            <tr key={g.id} className="row-ghost">
              <td className="mono">sending…</td>
              <td>{VEHICLE_LABEL[g.type]}</td>
              <td>{DIR_SHORT[g.direction]}</td>
              <td />
              <td />
              <td />
            </tr>
          ))}
          {j.vehicles.map((v) => (
            <tr key={v.vehicle_id} className={v.vehicle_type === "EMERGENCY" ? "row-emergency" : ""}>
              <td className="mono" title={v.vehicle_id}>
                {shortId(v.vehicle_id)}
              </td>
              <td>{VEHICLE_LABEL[v.vehicle_type]}</td>
              <td>{DIR_SHORT[v.direction]}</td>
              <td className="num mono">{v.sequence_no}</td>
              <td className="num mono">{duration(now - v.arrived_at)}</td>
              <td className="num">
                <button className="btn btn-small" disabled={pending[`clear-${v.vehicle_id}`]} onClick={() => void clear(v)}>
                  {pending[`clear-${v.vehicle_id}`] ? "…" : "Clear"}
                </button>
              </td>
            </tr>
          ))}
          {!j.vehicles.length && !props.ghosts.length && (
            <tr>
              <td colSpan={6} className="muted empty">
                No vehicles waiting.
              </td>
            </tr>
          )}
        </tbody>
      </table>
      <Note note={lastClear} />
    </Panel>
  );
}

/* --------------------------------------------------------------- override */

const TTL_OPTIONS = [15_000, 30_000, 60_000, 120_000] as const;

export function OverridePanel(props: Common) {
  const { j, now, run, pending, notes, operator, onState } = props;
  const [ttl, setTtl] = useState<number>(j.config.manual_override_ttl_ms);
  const locked = j.mode === "DEGRADED" ? "Locked while fail-safe is active." : j.mode === "EMERGENCY" ? "Locked during emergency preemption." : null;
  const request = (direction: Direction) =>
    run(
      "manual",
      () => api.command(j.id, { type: "MANUAL_GREEN_REQUEST", direction, ttl_ms: ttl, operator_id: operator, command_id: uuid() }),
      (d) => `${d.status} · hold ${PHASE_LABEL[PHASE_OF[direction]]} green for ${duration(ttl)}`,
    ).then((r) => r && onState(r.state));
  const auto = () =>
    run(
      "auto",
      () => api.command(j.id, { type: "RETURN_TO_AUTOMATIC", operator_id: operator, command_id: uuid() }),
      (d) => `${d.status} · return to automatic`,
    ).then((r) => r && onState(r.state));

  const m = j.manual;
  return (
    <Panel title="Manual override" meta="POST /api/junctions/:id/commands">
      <div className="override-state">
        {m ? (
          <>
            <b>{PHASE_LABEL[m.phase]} held</b> by <span className="mono">{m.operator_id ?? "unknown"}</span>
            {m.suspended ? " · suspended by emergency" : ""} · expires in <span className="mono">{duration(m.expires_at - now)}</span>
            <Meter value={m.expires_at - now} max={ttl} />
          </>
        ) : (
          <span className="muted">No override. Junction follows the scheduler.</span>
        )}
      </div>
      <Field label="Hold for">
        <Segmented name="Override duration" value={String(ttl) as `${number}`} options={TTL_OPTIONS.map(String) as `${number}`[]} onChange={(v) => setTtl(Number(v))} label={(v) => duration(Number(v))} />
      </Field>
      <div className="dir-pad" aria-label="Request green">
        {DIRECTIONS.map((d) => {
          const holding = m && !m.suspended && m.direction === d;
          return (
            <button
              key={d}
              className={`btn pad-${d.toLowerCase()} ${holding ? "btn-on" : ""}`}
              disabled={!!locked || pending.manual || !j.config.approaches.includes(d)}
              onClick={() => void request(d)}
              title={locked ?? `MANUAL_GREEN_REQUEST ${d}`}
            >
              Green {d}
            </button>
          );
        })}
        <span className="pad-centre mono">{PHASE_LABEL[j.active_phase]}</span>
      </div>
      <div className="row">
        <button className="btn" onClick={() => void auto()} disabled={pending.auto || j.mode === "DEGRADED"}>
          {pending.auto ? "Sending…" : "Return to automatic"}
        </button>
        {locked && <span className="hint">{locked}</span>}
      </div>
      <Note note={notes.manual} />
      <Note note={notes.auto} />
    </Panel>
  );
}

/* ------------------------------------------------------------- controller */

const PLC_TEXT: Record<PlcMode, string> = {
  AUTO_ACK: "Applies and ACKs after the normal latency.",
  DELAYED_ACK: "ACKs after the delay. Longer than the ACK timeout → fail-safe.",
  NACK: "Refuses every command → fail-safe.",
  OFFLINE: "Gateway reports the controller unreachable → fail-safe.",
  STUCK: "ACKs but its lamps never change → desired ≠ actual → fail-safe.",
  MANUAL: "No automatic answer. Use the buttons below; unanswered commands time out.",
};

export function ControllerPanel(props: Common) {
  const { j, now, run, pending, notes, onState } = props;
  const [info, setInfo] = useState<ControllerInfo | null>(null);
  const [delay, setDelay] = useState(j.controller.simulator.delay_ms);
  useThrottledEffect(() => {
    api.controller(j.id).then((r) => setInfo(r.data), () => undefined);
  }, `${j.id}:${j.version}`, 400);

  const sim = j.controller.simulator;
  const p = j.controller.pending_command;
  const setMode = (mode: PlcMode) =>
    run("plc", () => api.setController(j.id, { mode, latency_ms: sim.latency_ms, delay_ms: delay }), (d) => `simulator → ${d.simulator.mode}`).then(
      (r) => r && onState(r.state),
    );
  const respond = (result: "ACK" | "NACK" | "OFFLINE" | "DELAYED_ACK") =>
    p &&
    run(
      `resp-${result}`,
      () => api.ack({ junction_id: j.id, command_id: p.command_id, result, ...(result === "DELAYED_ACK" ? { delay_ms: delay } : {}) }),
      (d) => `${d.status} · ${result} for ${p.command_id.replace(`${j.id}-`, "")}`,
    ).then((r) => r && onState(r.state));
  const lastResp = Object.values(notes)
    .filter((n) => n.key.startsWith("resp-") || n.key === "plc")
    .sort((a, b) => b.at - a.at)[0];

  return (
    <Panel title="Signal controller" meta={<span className="mono">PLC simulator · {j.controller.status}</span>}>
      <Field label="Simulator behaviour" hint={PLC_TEXT[sim.mode]}>
        <Segmented name="Simulator behaviour" value={sim.mode} options={PLC_MODES} onChange={(m) => void setMode(m)} label={(m) => m.replace("_", " ")} disabled={() => !!pending.plc} />
      </Field>
      <div className="row">
        <Field label="Delay (ms)">
          <input type="number" min={0} max={60000} step={500} value={delay} onChange={(e) => setDelay(Number(e.target.value))} className="input input-num" />
        </Field>
        <span className="hint">
          ACK timeout {duration(j.config.ack_timeout_ms)} · latency {sim.latency_ms} ms
        </span>
      </div>

      <div className={`pending-cmd ${p ? "" : "idle"}`}>
        <div className="pending-head">
          <span>Pending command</span>
          {p ? <span className="mono">{p.command_id.replace(`${j.id}-`, "")} · {p.stage.replace("_", " ")}</span> : <span className="muted">none</span>}
        </div>
        {p && (
          <>
            <div className="pending-signals">
              {DIRECTIONS.map((d) => (
                <span key={d}>
                  <Lamp signal={p.signals[d]} hollow /> {DIR_SHORT[d]}
                </span>
              ))}
              <span className="mono">
                {duration(now - p.sent_at)} / {duration(j.config.ack_timeout_ms)}
              </span>
            </div>
            <Meter value={now - p.sent_at} max={j.config.ack_timeout_ms} />
          </>
        )}
        <div className="row respond">
          {(["ACK", "NACK", "OFFLINE"] as const).map((r) => (
            <button key={r} className="btn" disabled={!p || pending[`resp-${r}`]} onClick={() => void respond(r)}>
              {r}
            </button>
          ))}
          <button className="btn" disabled={!p || pending["resp-DELAYED_ACK"]} onClick={() => void respond("DELAYED_ACK")}>
            ACK in {duration(delay)}
          </button>
        </div>
        {!p && sim.mode !== "MANUAL" && <p className="hint">Commands are answered by the simulator. Switch it to MANUAL to answer them yourself.</p>}
      </div>
      <Note note={lastResp} />

      <table className="grid cmdlog">
        <thead>
          <tr>
            <th>Command</th>
            <th>Stage</th>
            <th>Lamps</th>
            <th>Status</th>
            <th className="num">RTT</th>
          </tr>
        </thead>
        <tbody>
          {(info?.recent_commands ?? []).slice(0, 7).map((c) => (
            <tr key={c.command_id} className={`st-${c.status.toLowerCase()}`}>
              <td className="mono" title={`${c.reason} · sent ${clock(c.sent_at, true)}`}>
                {c.command_id.replace(`${j.id}-`, "")}
              </td>
              <td>{c.stage.replace("_", " ")}</td>
              <td className="mono small">{signalsShort(c.signals)}</td>
              <td>{c.status.replace("_", " ")}</td>
              <td className="num mono">{c.latency_ms != null ? `${c.latency_ms}` : "—"}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </Panel>
  );
}

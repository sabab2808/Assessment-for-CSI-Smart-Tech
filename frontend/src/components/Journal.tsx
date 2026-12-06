import { Fragment, useCallback, useEffect, useState } from "react";
import { api } from "../api/client";
import { DIRECTIONS, MODES, type AuditRow, type Junction, type Stats } from "../api/types";
import { useThrottledEffect } from "../hooks/useLive";
import { MODE_CODE, MODE_LABEL, clock, duration, severityOf, summarize } from "../lib/format";
import { Panel } from "./ui";

const PAGE = 40;

export function EventJournal({ j }: { j: Junction }) {
  const [type, setType] = useState("");
  const [direction, setDirection] = useState("");
  const [mode, setMode] = useState("");
  const [follow, setFollow] = useState(true);
  const [rows, setRows] = useState<AuditRow[]>([]);
  const [cursor, setCursor] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [facets, setFacets] = useState<Array<{ event_type: string; count: number }>>([]);
  const [total, setTotal] = useState(0);
  const [open, setOpen] = useState<number | null>(null);
  const [chain, setChain] = useState<string | null>(null);

  const filters = { event_type: type || undefined, direction: direction || undefined, mode: mode || undefined };

  const load = useCallback(async () => {
    try {
      const r = await api.history(j.id, { ...filters, limit: PAGE });
      setRows(r.data.items);
      setCursor(r.data.next_cursor);
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [j.id, type, direction, mode]);

  useEffect(() => {
    setLoading(true);
    setOpen(null);
    void load();
  }, [load]);

  useThrottledEffect(
    () => {
      if (follow) void load();
    },
    `${j.id}:${j.version}`,
    700,
  );

  useThrottledEffect(
    () => {
      api.facets(j.id).then((r) => {
        setFacets(r.data.event_types);
        setTotal(r.data.total);
      }, () => undefined);
    },
    `${j.id}:${Math.floor(j.version / 10)}`,
    3000,
  );

  useEffect(() => setChain(null), [j.id]);

  const older = async () => {
    if (cursor == null) return;
    const r = await api.history(j.id, { ...filters, limit: PAGE, cursor });
    setRows((x) => [...x, ...r.data.items]);
    setCursor(r.data.next_cursor);
    setFollow(false);
  };

  const verify = async () => {
    setChain("checking…");
    try {
      const r = await api.verify(j.id);
      setChain(r.data.valid ? `chain valid · ${r.data.checked} rows` : `CHAIN BROKEN at #${r.data.first_invalid_id}`);
    } catch (e) {
      setChain((e as Error).message);
    }
  };

  return (
    <Panel
      title="Event journal"
      className="journal"
      meta={
        <span className="mono">
          {total.toLocaleString()} rows · append-only · <button className="link" onClick={() => void verify()}>verify hash chain</button>
          {chain && <span className={chain.startsWith("CHAIN") ? " bad" : ""}> · {chain}</span>}
        </span>
      }
    >
      <div className="filters">
        <label>
          <span>Event</span>
          <select className="input" value={type} onChange={(e) => setType(e.target.value)}>
            <option value="">All types</option>
            {facets.map((f) => (
              <option key={f.event_type} value={f.event_type}>
                {f.event_type} ({f.count})
              </option>
            ))}
          </select>
        </label>
        <label>
          <span>Approach</span>
          <select className="input" value={direction} onChange={(e) => setDirection(e.target.value)}>
            <option value="">All</option>
            {DIRECTIONS.map((d) => (
              <option key={d}>{d}</option>
            ))}
          </select>
        </label>
        <label>
          <span>Mode</span>
          <select className="input" value={mode} onChange={(e) => setMode(e.target.value)}>
            <option value="">All</option>
            {MODES.map((m) => (
              <option key={m} value={m}>
                {MODE_LABEL[m]}
              </option>
            ))}
          </select>
        </label>
        <label className="check">
          <input type="checkbox" checked={follow} onChange={(e) => setFollow(e.target.checked)} /> Follow live
        </label>
        {(type || direction || mode) && (
          <button className="link" onClick={() => (setType(""), setDirection(""), setMode(""))}>
            reset filters
          </button>
        )}
      </div>
      {error && <p className="note note-bad">Could not load the journal: {error}</p>}
      <div className="journal-scroll">
        <table className="grid audit">
          <thead>
            <tr>
              <th className="num">#</th>
              <th>Time</th>
              <th>Event</th>
              <th>App.</th>
              <th>Mode</th>
              <th>Detail</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <Fragment key={r.id}>
                <tr className={`sev-${severityOf(r.event_type)} ${open === r.id ? "row-open" : ""}`} onClick={() => setOpen(open === r.id ? null : r.id)}>
                  <td className="num mono muted">{r.id}</td>
                  <td className="mono">{clock(r.ts, true)}</td>
                  <td className="evt">
                    <i className="sev" />
                    {r.event_type}
                  </td>
                  <td>{r.direction?.[0] ?? ""}</td>
                  <td className="mono small">{r.mode_before === r.mode_after ? MODE_CODE[r.mode_after] : `${MODE_CODE[r.mode_before]}→${MODE_CODE[r.mode_after]}`}</td>
                  <td className="mono small detail">
                    {r.vehicle_id ? `vehicle=${r.vehicle_id}  ` : ""}
                    {r.command_id ? `cmd=${r.command_id.replace(`${j.id}-`, "")}  ` : ""}
                    {summarize(r.payload)}
                  </td>
                </tr>
                {open === r.id && (
                  <tr className="row-expanded">
                    <td />
                    <td colSpan={5}>
                      <pre className="mono">{JSON.stringify({ ...r, payload: r.payload }, null, 2)}</pre>
                    </td>
                  </tr>
                )}
              </Fragment>
            ))}
            {!rows.length && !loading && (
              <tr>
                <td colSpan={6} className="muted empty">
                  No events match these filters.
                </td>
              </tr>
            )}
            {loading && !rows.length && (
              <tr>
                <td colSpan={6} className="muted empty">
                  Loading journal…
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      <div className="row">
        <button className="btn" disabled={cursor == null} onClick={() => void older()}>
          {cursor == null ? "No older events" : "Load older"}
        </button>
        <span className="hint">Showing {rows.length}. Click a row for the full record.</span>
      </div>
    </Panel>
  );
}

export function ThroughputPanel({ j }: { j: Junction }) {
  const [stats, setStats] = useState<Stats | null>(null);
  useThrottledEffect(
    () => {
      api.stats(j.id).then((r) => setStats(r.data), () => undefined);
    },
    `${j.id}:${Math.floor(Date.now() / 10_000)}:${j.vehicles.length}`,
    2000,
  );
  const ack = stats?.controller_commands.find((c) => c.status === "ACKED");
  const ev = stats?.events ?? {};
  return (
    <Panel title="Last 60 minutes" meta="GET /stats · SQL aggregates">
      <table className="grid">
        <thead>
          <tr>
            <th>Approach</th>
            <th className="num">Passed</th>
            <th className="num">Avg wait</th>
            <th className="num">Max wait</th>
          </tr>
        </thead>
        <tbody>
          {(stats?.by_direction ?? []).map((d) => (
            <tr key={d.direction} className={j.config.approaches.includes(d.direction) ? "" : "row-absent"}>
              <th scope="row">{d.direction}</th>
              <td className="num mono">{d.passed}</td>
              <td className="num mono">{d.avg_wait_ms != null ? duration(d.avg_wait_ms) : "—"}</td>
              <td className="num mono">{d.max_wait_ms != null ? duration(d.max_wait_ms) : "—"}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <dl className="kv">
        <div>
          <dt>Phase changes</dt>
          <dd className="mono">{ev.PHASE_CHANGE_STARTED ?? 0}</dd>
        </div>
        <div>
          <dt>Emergency preemptions</dt>
          <dd className="mono">{ev.EMERGENCY_PREEMPTION_STARTED ?? 0}</dd>
        </div>
        <div>
          <dt>Fail-safe entries</dt>
          <dd className="mono">{ev.FAILSAFE_ENTERED ?? 0}</dd>
        </div>
        <div>
          <dt>Stale / late telemetry</dt>
          <dd className="mono">{(ev.TELEMETRY_STALE ?? 0) + (ev.LATE_ARRIVAL_IGNORED ?? 0)}</dd>
        </div>
        <div>
          <dt>Rejected commands</dt>
          <dd className="mono">{ev.COMMAND_REJECTED ?? 0}</dd>
        </div>
        <div>
          <dt>Controller ACK avg</dt>
          <dd className="mono">{ack?.avg_latency_ms != null ? `${ack.avg_latency_ms} ms (${ack.count})` : "—"}</dd>
        </div>
      </dl>
    </Panel>
  );
}

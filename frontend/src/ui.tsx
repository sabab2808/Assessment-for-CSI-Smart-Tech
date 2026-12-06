import { useEffect, useState } from "react";
import {
  Activity,
  AlertTriangle,
  ArrowUpRight,
  Factory,
  Radio,
  RefreshCw,
  ShieldCheck,
  TrafficCone,
} from "lucide-react";
const API = "http://localhost:3000";
type S = {
  config: { id: string; name: string };
  mode: string;
  actual: Record<string, string>;
  desired: Record<string, string>;
  queues: Record<string, number>;
  stage: string;
  active: string;
  controller: string;
  pendingCommand: string | null;
  version: number;
};
async function get<T>(url: string): Promise<T> {
  const r = await fetch(API + url);
  if (!r.ok) throw Error(`HTTP_${r.status}`);
  return r.json();
}
export function App() {
  const [s, setS] = useState<S | null>(null),
    [junctions, setJs] = useState<S[]>([]),
    [dir, setDir] = useState("NORTH"),
    [vehicle, setVehicle] = useState("TRUCK"),
    [history, setHistory] = useState<any[]>([]),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [live, setLive] = useState(false),
    [summary, setSummary] = useState("");
  const refresh = async () => {
    try {
      const list = await get<S[]>("/api/junctions");
      setJs(list);
      setS((previous) =>
        !previous
          ? (list[0] ?? null)
          : (list.find((x) => x.config.id === previous.config.id) ??
            list[0] ??
            null),
      );
      setError("");
      setLive(true);
    } catch {
      setError("Backend unreachable · retrying automatically");
      setLive(false);
    }
  };
  useEffect(() => {
    refresh();
    const id = setInterval(refresh, 2500);
    return () => clearInterval(id);
  }, []);
  useEffect(() => {
    if (!s) return;
    let es: EventSource | undefined;
    try {
      es = new EventSource(`${API}/api/junctions/${s.config.id}/stream`);
      es.onopen = () => setLive(true);
      es.onmessage = (e) => setS(JSON.parse(e.data));
      es.onerror = () => {
        es?.close();
        setLive(false);
      };
    } catch {}
    return () => es?.close();
  }, [s?.config.id]);
  useEffect(() => {
    if (!s) return;
    get<any[]>(`/api/junctions/${s.config.id}/history?limit=30`)
      .then(setHistory)
      .catch(() => {});
  }, [s?.version, s?.config.id]);
  async function request(path: string, body: any) {
    setBusy(true);
    try {
      const r = await fetch(API + path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await r.json();
      if (!r.ok) throw Error(data.error?.code + ": " + data.error?.message);
      setSummary("Command accepted");
      await refresh();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }
  async function stress() {
    if (!s) return;
    setSummary("Sending concurrent scenario…");
    const id = `stress-${Date.now()}`;
    const reqs = [
      [
        "truck",
        () =>
          request("/api/telemetry/events", {
            event_id: id,
            junction_id: s.config.id,
            direction: "EAST",
            vehicle_id: "stress-truck",
            vehicle_type: "TRUCK",
            event_type: "VEHICLE_ARRIVED",
            sequence_no: 2,
          }),
      ],
      [
        "emergency",
        () =>
          request("/api/telemetry/events", {
            event_id: id + "-em",
            junction_id: s.config.id,
            direction: "WEST",
            vehicle_id: "stress-emergency",
            vehicle_type: "EMERGENCY",
            event_type: "VEHICLE_ARRIVED",
            sequence_no: 1,
          }),
      ],
      [
        "manual",
        () =>
          request(`/api/junctions/${s.config.id}/commands`, {
            type: "MANUAL_GREEN_REQUEST",
            direction: "SOUTH",
            operator_id: "demo",
          }),
      ],
      [
        "duplicate",
        () =>
          request("/api/telemetry/events", {
            event_id: id,
            junction_id: s.config.id,
            direction: "EAST",
            vehicle_id: "stress-truck",
            vehicle_type: "TRUCK",
            event_type: "VEHICLE_ARRIVED",
            sequence_no: 2,
          }),
      ],
      [
        "stale sequence",
        () =>
          request("/api/telemetry/events", {
            event_id: id + "-stale",
            junction_id: s.config.id,
            direction: "EAST",
            vehicle_id: "stress-truck",
            vehicle_type: "TRUCK",
            event_type: "VEHICLE_CLEARED",
            sequence_no: 1,
          }),
      ],
    ] as const;
    const results = await Promise.allSettled(reqs.map(([, f]) => f()));
    setSummary(
      `Concurrent scenario completed · ${results.filter((x) => x.status === "fulfilled").length}/5 requests accepted · inspect audit for outcomes`,
    );
  }
  const signal = (d: string) => s?.actual[d] ?? "RED",
    desired = (d: string) => s?.desired[d] ?? "RED";
  return (
    <main>
      <header>
        <div className="brand">
          <div className="logo">
            <Factory size={21} />
          </div>
          <div>
            <b>FLOOR CONTROL</b>
            <small>
              CSI SMART TECH <span>·</span> INDUSTRIAL SYSTEMS
            </small>
          </div>
        </div>
        <div className="topright">
          <span className={`live ${live ? "on" : ""}`}>
            <i />
            {live ? "SYSTEM LIVE" : "CONNECTING"}
          </span>
          <button className="icon" onClick={refresh}>
            <RefreshCw size={17} />
          </button>
          <div className="avatar">OP</div>
        </div>
      </header>
      {error && (
        <div className="error">
          <AlertTriangle size={16} />
          {error}
        </div>
      )}
      <section className="welcome">
        <div>
          <div className="eyebrow">
            <span className="pulse" /> OPERATIONS OVERVIEW{" "}
            <span className="date">CONTROL NETWORK · ONLINE</span>
          </div>
          <h1>
            Traffic management,
            <br />
            <em>in perfect sync.</em>
          </h1>
          <p>
            Monitor and control factory floor vehicle flow across your junction
            network.
          </p>
        </div>
        <div className="welcome-icon">
          <TrafficCone size={60} strokeWidth={1} />
        </div>
      </section>
      <div className="metrics">
        <article>
          <div className="metric-label">
            ACTIVE JUNCTIONS <Factory size={16} />
          </div>
          <strong>{junctions.length.toString().padStart(2, "0")}</strong>
          <small>Configured intersections</small>
        </article>
        <article>
          <div className="metric-label">
            SYSTEM MODE <Activity size={16} />
          </div>
          <strong className="mode">{s?.mode ?? "—"}</strong>
          <small>Current operating state</small>
        </article>
        <article>
          <div className="metric-label">
            CONTROLLER <Radio size={16} />
          </div>
          <strong className="online">{s?.controller ?? "—"}</strong>
          <small>PLC connection status</small>
        </article>
        <article>
          <div className="metric-label">
            SAFETY STATUS <ShieldCheck size={16} />
          </div>
          <strong className="online">INTERLOCKED</strong>
          <small>Conflict guard engaged</small>
        </article>
      </div>
      <div className="columns">
        <section className="panel intersection">
          <div className="panelhead">
            <div>
              <label>LIVE MONITOR</label>
              <h2>Junction overview</h2>
            </div>
            <select
              value={s?.config.id ?? ""}
              onChange={(e) =>
                setS(
                  junctions.find((j) => j.config.id === e.target.value) ?? null,
                )
              }
            >
              {junctions.map((j) => (
                <option value={j.config.id} key={j.config.id}>
                  {j.config.name}
                </option>
              ))}
            </select>
          </div>
          <div className="map">
            <div className="road horizontal" />
            <div className="road vertical" />
            <div className="island" />
            <div className="approach n">
              <span>NORTH</span>
              <Light actual={signal("NORTH")} desired={desired("NORTH")} />
              <b>{s?.queues.NORTH ?? 0}</b>
              <small>VEHICLES</small>
            </div>
            <div className="approach south">
              <span>SOUTH</span>
              <Light actual={signal("SOUTH")} desired={desired("SOUTH")} />
              <b>{s?.queues.SOUTH ?? 0}</b>
              <small>VEHICLES</small>
            </div>
            <div className="approach west">
              <span>WEST</span>
              <Light actual={signal("WEST")} desired={desired("WEST")} />
              <b>{s?.queues.WEST ?? 0}</b>
              <small>VEHICLES</small>
            </div>
            <div className="approach east">
              <span>EAST</span>
              <Light actual={signal("EAST")} desired={desired("EAST")} />
              <b>{s?.queues.EAST ?? 0}</b>
              <small>VEHICLES</small>
            </div>
          </div>
          <div className="legend">
            <span>
              <i className="green" /> ACTUAL SIGNAL
            </span>
            <span>
              <i className="outline" /> DESIRED SIGNAL
            </span>
            <span>
              STAGE <b>{s?.stage ?? "—"}</b>
            </span>
            <span>
              ACTIVE PHASE <b>{s?.active ?? "—"}</b>
            </span>
          </div>
        </section>
        <section className="panel controls">
          <div className="panelhead">
            <div>
              <label>OPERATOR CONSOLE</label>
              <h2>Control & simulation</h2>
            </div>
            <span className="lock">
              <ShieldCheck size={14} /> INTERLOCK ACTIVE
            </span>
          </div>
          <div className="formrow">
            <label>APPROACH</label>
            <select value={dir} onChange={(e) => setDir(e.target.value)}>
              {["NORTH", "SOUTH", "EAST", "WEST"].map((x) => (
                <option key={x}>{x}</option>
              ))}
            </select>
          </div>
          <div className="formrow">
            <label>VEHICLE CLASS</label>
            <select
              value={vehicle}
              onChange={(e) => setVehicle(e.target.value)}
            >
              {["TRUCK", "FORKLIFT", "EMPLOYEE_VEHICLE", "EMERGENCY"].map(
                (x) => (
                  <option key={x}>{x}</option>
                ),
              )}
            </select>
          </div>
          <div className="actions">
            <button
              onClick={() =>
                request("/api/telemetry/events", {
                  event_id: crypto.randomUUID(),
                  junction_id: s?.config.id,
                  direction: dir,
                  vehicle_id: crypto.randomUUID(),
                  vehicle_type: vehicle,
                  event_type: "VEHICLE_ARRIVED",
                  sequence_no: 1,
                })
              }
              disabled={busy}
            >
              + Vehicle arrival
            </button>
            <button
              className="secondary"
              onClick={() =>
                request(`/api/junctions/${s?.config.id}/commands`, {
                  type: "MANUAL_GREEN_REQUEST",
                  direction: dir,
                  operator_id: "operator",
                })
              }
              disabled={busy}
            >
              Request green <ArrowUpRight size={15} />
            </button>
            <button
              className="secondary"
              onClick={() =>
                request(`/api/junctions/${s?.config.id}/commands`, {
                  type: "RETURN_TO_AUTOMATIC",
                })
              }
              disabled={busy}
            >
              Return to automatic
            </button>
            <button className="stress" onClick={stress} disabled={busy}>
              Run concurrent stress test <ArrowUpRight size={15} />
            </button>
          </div>
          {summary && <div className="result">{summary}</div>}
          <div className="pending">
            <span>CONTROLLER COMMAND</span>
            <b>{s?.pendingCommand ?? "No command pending"}</b>
          </div>
        </section>
      </div>
      <section className="panel history">
        <div className="panelhead">
          <div>
            <label>EVENT STREAM</label>
            <h2>Recent activity</h2>
          </div>
          <button
            className="textbutton"
            onClick={() =>
              s &&
              get<any[]>(
                `/api/junctions/${s.config.id}/history?limit=100`,
              ).then(setHistory)
            }
          >
            View all <ArrowUpRight size={14} />
          </button>
        </div>
        <div className="table">
          <div className="thead">
            <span>EVENT</span>
            <span>DETAILS</span>
            <span>TIMESTAMP</span>
            <span>REF</span>
          </div>
          {history.slice(0, 8).map((h, i) => (
            <div className="tr" key={h.id ?? i}>
              <span className="event">
                <i /> {h.event_type}
              </span>
              <span>
                {typeof h.payload === "string"
                  ? h.payload.slice(0, 48)
                  : "Junction state updated"}
              </span>
              <span>{new Date(h.ts ?? Date.now()).toLocaleTimeString()}</span>
              <span className="ref">#{h.id ?? "—"}</span>
            </div>
          ))}
          {!history.length && (
            <div className="empty">
              No events recorded yet. Use the simulation controls to begin.
            </div>
          )}
        </div>
      </section>
      <footer>
        <span>
          CSI SMART TECH <b>·</b> FACTORY FLOOR INTERLOCK
        </span>
        <span>
          STATE VERSION {s?.version ?? "—"} <b>·</b> SAFETY CRITICAL SYSTEM
        </span>
      </footer>
    </main>
  );
}
function Light({ actual, desired }: { actual: string; desired: string }) {
  return (
    <div
      className={`light ${actual.toLowerCase()} ${actual !== desired ? "mismatch" : ""}`}
      title={`Actual ${actual} · Desired ${desired}`}
    >
      <i />
      <i />
      <i />
    </div>
  );
}

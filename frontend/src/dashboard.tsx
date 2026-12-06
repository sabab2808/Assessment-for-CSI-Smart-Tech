import { useCallback, useEffect, useMemo, useRef, useState } from "react";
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
type Dir = "NORTH" | "SOUTH" | "EAST" | "WEST";
type Vehicle = {
  direction: Dir;
  type: string;
  sequence: number;
  arrivedAt: number;
};
type Snapshot = {
  config: { id: string; name: string };
  mode: string;
  actual: Record<Dir, string>;
  desired: Record<Dir, string>;
  queues: Record<Dir, number>;
  vehicles: Record<string, Vehicle>;
  stage: string;
  active: string;
  controller: string;
  pendingCommand: string | null;
  deadline: number | null;
  version: number;
};
type Audit = {
  id: number;
  ts: number;
  event_type: string;
  payload: string;
  mode_before: string;
  mode_after: string;
};
async function api<T>(path: string, body?: unknown): Promise<T> {
  const r = await fetch(
    API + path,
    body
      ? {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }
      : {},
  );
  const data = await r.json();
  if (!r.ok)
    throw Error(
      `${data.error?.code ?? r.status}: ${data.error?.message ?? "Request failed"}`,
    );
  return data;
}
const dirs: Dir[] = ["NORTH", "SOUTH", "EAST", "WEST"];
export function Dashboard() {
  const [junctions, setJunctions] = useState<Snapshot[]>([]),
    [s, setS] = useState<Snapshot | null>(null),
    [dir, setDir] = useState<Dir>("NORTH"),
    [vehicleType, setVehicleType] = useState("TRUCK"),
    [selectedVehicle, setSelectedVehicle] = useState(""),
    [audit, setAudit] = useState<Audit[]>([]),
    [eventFilter, setEventFilter] = useState(""),
    [dirFilter, setDirFilter] = useState(""),
    [newId, setNewId] = useState(""),
    [newName, setNewName] = useState(""),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [live, setLive] = useState(false),
    [notice, setNotice] = useState("");
  const retryDelay = useRef(3000);
  const load = useCallback(async () => {
    try {
      const list = await api<Snapshot[]>("/api/junctions");
      setJunctions(list);
      setS((prev) =>
        prev
          ? (list.find((j) => j.config.id === prev.config.id) ??
            list[0] ??
            null)
          : (list[0] ?? null),
      );
      setLive(true);
      setError("");
      retryDelay.current = 3000;
    } catch (e) {
      setLive(false);
      setError(`Backend unavailable · ${String(e)}`);
      retryDelay.current = Math.min(retryDelay.current * 2, 30000);
    }
  }, []);
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      await load();
      if (active) timer = setTimeout(poll, retryDelay.current);
    };
    void poll();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [load]);
  useEffect(() => {
    if (!s) return;
    const es = new EventSource(`${API}/api/junctions/${s.config.id}/stream`);
    es.onopen = () => setLive(true);
    es.onmessage = (e) => setS(JSON.parse(e.data));
    es.onerror = () => setLive(false);
    return () => es.close();
  }, [s?.config.id]);
  const historyUrl = useMemo(() => {
    const q = new URLSearchParams({ limit: "40" });
    if (eventFilter) q.set("event_type", eventFilter);
    if (dirFilter) q.set("direction", dirFilter);
    return `/api/junctions/${s?.config.id}/history?${q}`;
  }, [s?.config.id, eventFilter, dirFilter]);
  useEffect(() => {
    if (s)
      void api<Audit[]>(historyUrl)
        .then(setAudit)
        .catch(() => {});
  }, [s?.version, historyUrl]);
  const send = async (path: string, body: unknown) => {
    setBusy(true);
    try {
      await api(path, body);
      setNotice("Request completed");
      await load();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };
  const arrival = () =>
    send("/api/telemetry/events", {
      event_id: crypto.randomUUID(),
      junction_id: s?.config.id,
      direction: dir,
      vehicle_id: crypto.randomUUID(),
      vehicle_type: vehicleType,
      event_type: "VEHICLE_ARRIVED",
      sequence_no: 1,
      timestamp: Date.now(),
    });
  const clearVehicle = () => {
    if (!s || !selectedVehicle) return;
    const v = s.vehicles[selectedVehicle];
    void send("/api/telemetry/events", {
      event_id: crypto.randomUUID(),
      junction_id: s.config.id,
      direction: v.direction,
      vehicle_id: selectedVehicle,
      vehicle_type: v.type,
      event_type: "VEHICLE_CLEARED",
      sequence_no: v.sequence + 1,
      timestamp: Date.now(),
    });
    setSelectedVehicle("");
  };
  const loadMore = async () => {
    if (!audit.length) return;
    try {
      const older = await api<Audit[]>(
        `${historyUrl}&cursor=${audit[audit.length - 1].id}`,
      );
      setAudit((previous) => [...previous, ...older]);
    } catch (e) {
      setError(String(e));
    }
  };
  const stress = async () => {
    if (!s) return;
    setBusy(true);
    const id = crypto.randomUUID(),
      truck = crypto.randomUUID();
    const req = [
      [
        "Truck arrival",
        () =>
          api("/api/telemetry/events", {
            event_id: id,
            junction_id: s.config.id,
            direction: "EAST",
            vehicle_id: truck,
            vehicle_type: "TRUCK",
            event_type: "VEHICLE_ARRIVED",
            sequence_no: 2,
          }),
      ],
      [
        "Emergency arrival",
        () =>
          api("/api/telemetry/events", {
            event_id: id + "-em",
            junction_id: s.config.id,
            direction: "WEST",
            vehicle_id: "em-" + id,
            vehicle_type: "EMERGENCY",
            event_type: "VEHICLE_ARRIVED",
            sequence_no: 1,
          }),
      ],
      [
        "Manual request",
        () =>
          api(`/api/junctions/${s.config.id}/commands`, {
            type: "MANUAL_GREEN_REQUEST",
            direction: "SOUTH",
            operator_id: "stress",
          }),
      ],
      [
        "Duplicate event",
        () =>
          api("/api/telemetry/events", {
            event_id: id,
            junction_id: s.config.id,
            direction: "EAST",
            vehicle_id: truck,
            vehicle_type: "TRUCK",
            event_type: "VEHICLE_ARRIVED",
            sequence_no: 2,
          }),
      ],
      [
        "Stale sequence",
        () =>
          api("/api/telemetry/events", {
            event_id: id + "-stale",
            junction_id: s.config.id,
            direction: "EAST",
            vehicle_id: truck,
            vehicle_type: "TRUCK",
            event_type: "VEHICLE_CLEARED",
            sequence_no: 1,
          }),
      ],
    ] as const;
    const out = await Promise.allSettled(req.map(([, f]) => f()));
    const snapshot = await api<Snapshot>(`/api/junctions/${s.config.id}`);
    const hasConflictingGreen = (signals: Record<Dir, string>) =>
      (signals.NORTH === "GREEN" || signals.SOUTH === "GREEN") &&
      (signals.EAST === "GREEN" || signals.WEST === "GREEN");
    const queueMatchesVehicles = dirs.every(
      (d) =>
        snapshot.queues[d] ===
        Object.values(snapshot.vehicles).filter((v) => v.direction === d)
          .length,
    );
    const safetyChecks =
      !hasConflictingGreen(snapshot.desired) &&
      !hasConflictingGreen(snapshot.actual) &&
      queueMatchesVehicles &&
      Object.values(snapshot.queues).every((count) => count >= 0) &&
      (snapshot.stage !== "ALL_RED" ||
        Object.values(snapshot.desired).every((signal) => signal === "RED"));
    setS(snapshot);
    setNotice(
      `Stress run: ${out.filter((x) => x.status === "fulfilled").length}/5 requests completed · ${safetyChecks ? "SAFETY CHECKS PASSED" : "SAFETY CHECK FAILED"} · queue counts ${queueMatchesVehicles ? "match" : "do not match"} vehicle state`,
    );
    setBusy(false);
    await load();
  };
  const create = async () => {
    if (!newId.trim() || !newName.trim())
      return setError("Enter a junction ID and name");
    await send("/api/junctions", { id: newId.trim(), name: newName.trim() });
    setNewId("");
    setNewName("");
  };
  const actual = (d: Dir) => s?.actual[d] ?? "RED",
    desired = (d: Dir) => s?.desired[d] ?? "RED";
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
          <button className="icon" onClick={() => void load()}>
            <RefreshCw size={17} />
          </button>
          <div className="avatar">OP</div>
        </div>
      </header>
      {error && (
        <div className="error">
          <AlertTriangle size={16} />
          {error}
          <button className="textbutton" onClick={() => void load()}>
            Retry
          </button>
        </div>
      )}
      <section className="welcome">
        <div>
          <div className="eyebrow">
            <span className="pulse" /> OPERATIONS OVERVIEW{" "}
            <span className="date">
              CONTROL NETWORK · {live ? "CONNECTED" : "RECONNECTING"}
            </span>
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
          <strong>{String(junctions.length).padStart(2, "0")}</strong>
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
          <strong className={s?.mode === "DEGRADED" ? "mode" : "online"}>
            {s?.mode === "DEGRADED" ? "FAIL SAFE" : "INTERLOCKED"}
          </strong>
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
            {dirs.map((d) => (
              <div
                key={d}
                className={`approach ${d === "NORTH" ? "n" : d.toLowerCase()}`}
              >
                <span>{d}</span>
                <div
                  className={`light ${actual(d).toLowerCase()} ${actual(d) !== desired(d) ? "mismatch" : ""}`}
                  title={`Actual ${actual(d)} · Desired ${desired(d)}`}
                >
                  <i />
                  <i />
                  <i />
                </div>
                <b>{s?.queues[d] ?? 0}</b>
                <small>VEHICLES</small>
              </div>
            ))}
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
              PHASE <b>{s?.active ?? "—"}</b>
            </span>
            <span>
              COUNTDOWN{" "}
              <b>
                {s?.deadline
                  ? `${Math.max(0, Math.ceil((s.deadline - Date.now()) / 1000))}s`
                  : "—"}
              </b>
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
            <select value={dir} onChange={(e) => setDir(e.target.value as Dir)}>
              {dirs.map((d) => (
                <option key={d}>{d}</option>
              ))}
            </select>
          </div>
          <div className="formrow">
            <label>VEHICLE CLASS</label>
            <select
              value={vehicleType}
              onChange={(e) => setVehicleType(e.target.value)}
            >
              {["TRUCK", "FORKLIFT", "EMPLOYEE_VEHICLE", "EMERGENCY"].map(
                (v) => (
                  <option key={v}>{v}</option>
                ),
              )}
            </select>
          </div>
          <div className="actions">
            <button disabled={busy || !s} onClick={() => void arrival()}>
              + Vehicle arrival
            </button>
            <select
              aria-label="Present vehicle"
              value={selectedVehicle}
              onChange={(e) => setSelectedVehicle(e.target.value)}
            >
              <option value="">Select vehicle to clear</option>
              {Object.entries(s?.vehicles ?? {}).map(([id, v]) => (
                <option key={id} value={id}>
                  {v.type} · {v.direction} · {id.slice(0, 8)}
                </option>
              ))}
            </select>
            <button
              className="secondary"
              disabled={busy || !selectedVehicle}
              onClick={clearVehicle}
            >
              Clear selected vehicle
            </button>
            <button
              className="secondary"
              disabled={busy || !s}
              onClick={() =>
                void send(`/api/junctions/${s?.config.id}/commands`, {
                  type: "MANUAL_GREEN_REQUEST",
                  direction: dir,
                  operator_id: "operator",
                })
              }
            >
              Request green <ArrowUpRight size={15} />
            </button>
            <button
              className="secondary"
              disabled={busy || !s}
              onClick={() =>
                void send(`/api/junctions/${s?.config.id}/commands`, {
                  type: "RETURN_TO_AUTOMATIC",
                  operator_id: "operator",
                })
              }
            >
              Return to automatic
            </button>
            <button
              className="secondary"
              disabled={busy || !s?.pendingCommand}
              onClick={() =>
                void send("/api/controller/ack", {
                  junction_id: s?.config.id,
                  command_id: s?.pendingCommand,
                  result: "ACK",
                })
              }
            >
              ACK pending command
            </button>
            <button
              className="secondary"
              disabled={busy || !s?.pendingCommand}
              onClick={() =>
                void send("/api/controller/ack", {
                  junction_id: s?.config.id,
                  command_id: s?.pendingCommand,
                  result: "NACK",
                })
              }
            >
              NACK pending command
            </button>
            <button
              className="stress"
              disabled={busy || !s}
              onClick={() => void stress()}
            >
              Run concurrent stress test <ArrowUpRight size={15} />
            </button>
          </div>
          {notice && <div className="result">{notice}</div>}
          <div className="pending">
            <span>PENDING COMMAND</span>
            <b>{s?.pendingCommand ?? "No command pending"}</b>
          </div>
        </section>
      </div>
      <section className="panel create-panel">
        <div className="panelhead">
          <div>
            <label>NETWORK MANAGEMENT</label>
            <h2>Create junction</h2>
          </div>
        </div>
        <div className="create-form">
          <input
            value={newId}
            onChange={(e) => setNewId(e.target.value)}
            placeholder="junction-b (ID)"
          />
          <input
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            placeholder="Bay entrance (name)"
          />
          <button disabled={busy} onClick={() => void create()}>
            Create junction
          </button>
        </div>
      </section>
      <section className="panel history">
        <div className="panelhead">
          <div>
            <label>EVENT STREAM</label>
            <h2>Audit history</h2>
          </div>
          <div className="filters">
            <select
              value={eventFilter}
              onChange={(e) => setEventFilter(e.target.value)}
            >
              <option value="">All events</option>
              {[
                "VEHICLE_ARRIVED",
                "VEHICLE_CLEARED",
                "IGNORED_STALE",
                "MANUAL_REQUEST",
                "EMERGENCY_ARRIVED",
                "CONTROLLER_FAILURE",
                "ACK_TIMEOUT",
              ].map((x) => (
                <option key={x}>{x}</option>
              ))}
            </select>
            <select
              value={dirFilter}
              onChange={(e) => setDirFilter(e.target.value)}
            >
              <option value="">All directions</option>
              {dirs.map((x) => (
                <option key={x}>{x}</option>
              ))}
            </select>
          </div>
        </div>
        <div className="table">
          <div className="thead">
            <span>EVENT</span>
            <span>DETAILS</span>
            <span>TIME</span>
            <span>MODE</span>
          </div>
          {audit.slice(0, 12).map((a) => (
            <div className="tr" key={a.id}>
              <span className="event">
                <i />
                {a.event_type}
              </span>
              <span>{a.payload?.slice(0, 60)}</span>
              <span>{new Date(a.ts).toLocaleTimeString()}</span>
              <span>
                {a.mode_before} → {a.mode_after}
              </span>
            </div>
          ))}
          {!audit.length && (
            <div className="empty">No audit records match these filters.</div>
          )}
        </div>
        <button className="textbutton" onClick={() => void loadMore()}>
          Load older events
        </button>
      </section>
      <footer>
        <span>
          CSI SMART TECH <b>·</b> FACTORY FLOOR INTERLOCK
        </span>
        <span>
          VERSION {s?.version ?? "—"} <b>·</b> SAFETY CRITICAL SYSTEM
        </span>
      </footer>
    </main>
  );
}

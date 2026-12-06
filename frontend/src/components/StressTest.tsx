import { useState } from "react";
import { ApiError, api } from "../api/client";
import { DIRECTIONS, PHASE_OF, type AuditRow, type Direction, type Junction } from "../api/types";
import { clock, uuid } from "../lib/format";
import { Panel } from "./ui";

interface Shot {
  label: string;
  http: number;
  result: string;
  ms: number;
}

interface Check {
  label: string;
  pass: boolean;
  detail: string;
}

interface RunReport {
  startedAt: number;
  shots: Shot[];
  checks: Check[];
  audit: AuditRow[];
  vehicles: { truck: string; amb: string; truckDir: Direction; ambDir: Direction };
}

const conflicting = (s: Junction["desired_signals"]) =>
  DIRECTIONS.some((d) => PHASE_OF[d] === "NS" && s[d] === "GREEN") && DIRECTIONS.some((d) => PHASE_OF[d] === "EW" && s[d] === "GREEN");

/**
 * Fires five requests in the same tick so they hit the server back to back:
 * truck arrival, emergency arrival, manual green on the crossing phase, the
 * truck event again (same event_id) and an out-of-order clear for the truck.
 * Then reads the state back and checks the invariants.
 */
export function StressTestPanel({ j, operator, onState }: { j: Junction; operator: string; onState: (j: Junction) => void }) {
  const [busy, setBusy] = useState(false);
  const [report, setReport] = useState<RunReport | null>(null);

  const pick = (phase: "NS" | "EW", prefer: Direction) =>
    j.config.approaches.includes(prefer) ? prefer : j.config.approaches.find((d) => PHASE_OF[d] === phase)!;

  const runTest = async () => {
    setBusy(true);
    const tag = Math.random().toString(36).slice(2, 6);
    const truck = `stress-truck-${tag}`;
    const amb = `stress-amb-${tag}`;
    const truckDir = pick("EW", "EAST");
    const ambDir = pick("EW", "WEST");
    const manualDir = pick("NS", "SOUTH");
    const truckEvent = {
      event_id: `stress-${tag}-truck`,
      junction_id: j.id,
      event_type: "VEHICLE_ARRIVED",
      vehicle_id: truck,
      vehicle_type: "TRUCK",
      direction: truckDir,
      sequence_no: 2,
      timestamp: Date.now(),
    };
    const startedAt = Date.now();
    const shoot = async (label: string, fn: () => Promise<{ status: number; data: any }>): Promise<Shot> => {
      const t0 = performance.now();
      try {
        const r = await fn();
        const d = r.data;
        return { label, http: r.status, result: [d.status, d.outcome].filter(Boolean).join(" · "), ms: performance.now() - t0 };
      } catch (e) {
        const err = e as ApiError;
        return { label, http: err.status, result: err.code, ms: performance.now() - t0 };
      }
    };
    const shots = await Promise.all([
      shoot(`Truck arrives ${truckDir}`, () => api.telemetry(truckEvent)),
      shoot(`Emergency arrives ${ambDir}`, () =>
        api.telemetry({ ...truckEvent, event_id: `stress-${tag}-amb`, vehicle_id: amb, vehicle_type: "EMERGENCY", direction: ambDir, sequence_no: 1 }),
      ),
      shoot(`Manual green ${manualDir}`, () =>
        api.command(j.id, { type: "MANUAL_GREEN_REQUEST", direction: manualDir, operator_id: `${operator}/stress`, command_id: `stress-${tag}-manual` }),
      ),
      shoot("Same truck event again", () => api.telemetry(truckEvent)),
      shoot("Truck clear, older sequence_no", () =>
        api.telemetry({ ...truckEvent, event_id: `stress-${tag}-stale`, event_type: "VEHICLE_CLEARED", sequence_no: 1 }),
      ),
    ]);

    let checks: Check[] = [];
    let audit: AuditRow[] = [];
    try {
      const [state, history, verify] = await Promise.all([
        api.junction(j.id),
        api.history(j.id, { from: startedAt - 50, limit: 100 }),
        api.verify(j.id),
      ]);
      const s = state.data;
      onState(s);
      audit = history.data.items.slice().reverse();
      const truckCopies = [shots[0], shots[3]].map((x) => x.result.split(" · ")[0]).sort();
      const queueOk = DIRECTIONS.every((d) => s.queues[d] === s.vehicles.filter((v) => v.direction === d).length);
      const truckCount = s.vehicles.filter((v) => v.vehicle_id === truck).length;
      checks = [
        { label: "No conflicting greens (commanded)", pass: !conflicting(s.desired_signals), detail: Object.values(s.desired_signals).join(" ") },
        { label: "No conflicting greens (confirmed)", pass: !conflicting(s.actual_signals), detail: Object.values(s.actual_signals).join(" ") },
        { label: "Duplicate event applied once", pass: truckCopies.join() === "accepted,duplicate", detail: truckCopies.join(" / ") },
        { label: "Truck counted exactly once", pass: truckCount === 1, detail: `${truckCount} in queue` },
        { label: "Queues match vehicle list", pass: queueOk, detail: DIRECTIONS.map((d) => `${d[0]}${s.queues[d]}`).join(" ") },
        {
          label: "Emergency took priority",
          pass: s.mode === "EMERGENCY" || s.mode === "DEGRADED",
          detail: `mode ${s.mode}; manual → ${shots[2].http} ${shots[2].result}`,
        },
        { label: "Audit hash chain intact", pass: verify.data.valid, detail: `${verify.data.checked} rows checked` },
      ];
    } catch (e) {
      checks = [{ label: "Read back state", pass: false, detail: (e as Error).message }];
    }
    setReport({ startedAt, shots, checks, audit, vehicles: { truck, amb, truckDir, ambDir } });
    setBusy(false);
  };

  const clearUp = async () => {
    if (!report) return;
    const live = await api.junction(j.id).then((r) => r.data, () => null);
    for (const v of live?.vehicles.filter((x) => x.vehicle_id === report.vehicles.truck || x.vehicle_id === report.vehicles.amb) ?? [])
      await api
        .telemetry({
          event_id: uuid(),
          junction_id: j.id,
          event_type: "VEHICLE_CLEARED",
          vehicle_id: v.vehicle_id,
          vehicle_type: v.vehicle_type,
          direction: v.direction,
          sequence_no: v.sequence_no + 1,
          timestamp: Date.now(),
        })
        .then((r) => r.data.state && onState(r.data.state), () => undefined);
  };

  const passed = report?.checks.every((c) => c.pass);
  return (
    <Panel
      title="Concurrent stress test"
      meta={report ? <span className={passed ? "mono" : "mono bad"}>{passed ? "ALL CHECKS PASS" : "CHECK FAILED"}</span> : "5 requests, same tick"}
    >
      <p className="explain">
        Sends five requests at once: truck arrival, emergency arrival, manual green on the crossing phase, the same truck event again, and a truck clear with an
        older sequence number. The per-junction queue serialises them; the checks read the result back.
      </p>
      <div className="row">
        <button className="btn btn-primary" onClick={() => void runTest()} disabled={busy}>
          {busy ? "Running…" : "Run concurrent stress test"}
        </button>
        {report && (
          <button className="btn" onClick={() => void clearUp()} disabled={busy}>
            Clear test vehicles
          </button>
        )}
      </div>
      {report && (
        <>
          <table className="grid stress">
            <thead>
              <tr>
                <th>Request</th>
                <th className="num">HTTP</th>
                <th>Result</th>
                <th className="num">ms</th>
              </tr>
            </thead>
            <tbody>
              {report.shots.map((s) => (
                <tr key={s.label}>
                  <td>{s.label}</td>
                  <td className="num mono">{s.http || "—"}</td>
                  <td className="mono">{s.result}</td>
                  <td className="num mono">{s.ms.toFixed(0)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <ul className="checks">
            {report.checks.map((c) => (
              <li key={c.label} className={c.pass ? "pass" : "fail"}>
                <span className="mark">{c.pass ? "PASS" : "FAIL"}</span>
                <span>{c.label}</span>
                <span className="mono muted">{c.detail}</span>
              </li>
            ))}
          </ul>
          <details className="stress-audit">
            <summary>
              {report.audit.length} audit rows written since {clock(report.startedAt, true)}
            </summary>
            <ol className="mono small">
              {report.audit.map((a) => (
                <li key={a.id}>
                  #{a.id} {a.event_type}
                  {a.direction ? ` ${a.direction}` : ""} <span className="muted">({a.mode_before}→{a.mode_after})</span>
                </li>
              ))}
            </ol>
          </details>
        </>
      )}
    </Panel>
  );
}

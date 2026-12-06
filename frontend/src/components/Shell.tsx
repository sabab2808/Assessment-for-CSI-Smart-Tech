import { useEffect, useRef, useState, type FormEvent } from "react";
import { ApiError, DEMO, api } from "../api/client";
import { DIRECTIONS, PHASE_OF, PLC_MODES, type Direction, type Junction, type PlcMode } from "../api/types";
import type { Transport } from "../hooks/useLive";
import { MODE_CODE, PHASE_LABEL, clock, duration } from "../lib/format";
import { Field } from "./ui";

export function TopBar(props: {
  list: Junction[] | null;
  selected: string | null;
  onSelect: (id: string) => void;
  onCreate: () => void;
  operator: string;
  setOperator: (v: string) => void;
  transport: Transport;
  online: boolean | null;
  serverNow: number;
}) {
  const link =
    props.online === false
      ? "NO LINK"
      : DEMO
        ? "DEMO · IN BROWSER"
        : props.transport === "live"
          ? "LINK · SSE"
          : props.transport === "polling"
            ? "LINK · POLLING"
            : "CONNECTING";
  return (
    <header className="topbar">
      <div className="brand">
        <b>BAY INTERLOCK</b>
        <span>Floor traffic control</span>
      </div>
      <nav className="tabs" aria-label="Junctions">
        {(props.list ?? []).map((j) => (
          <button
            key={j.id}
            className={`tab ${j.id === props.selected ? "tab-on" : ""} tab-${j.mode.toLowerCase()}`}
            onClick={() => props.onSelect(j.id)}
            aria-current={j.id === props.selected ? "page" : undefined}
          >
            <span className="tab-name">{j.name}</span>
            <span className="tab-mode mono">{MODE_CODE[j.mode]}</span>
            <span className="tab-q mono">{Object.values(j.queues).reduce((a, b) => a + b, 0)}</span>
          </button>
        ))}
        <button className="tab tab-add" onClick={props.onCreate}>
          + Junction
        </button>
      </nav>
      <div className="status">
        <label className="operator">
          <span>Operator</span>
          <input value={props.operator} onChange={(e) => props.setOperator(e.target.value.slice(0, 32))} spellCheck={false} />
        </label>
        <span
          className={`linkstat ${props.online === false ? "linkstat-down" : DEMO ? "linkstat-demo" : props.transport === "live" ? "linkstat-up" : ""}`}
          title={DEMO ? "Demo: the interlock runs in this browser tab with a simulated PLC. No server, no physical equipment." : undefined}
        >
          {link}
        </span>
        <span className="mono clock">{clock(props.serverNow)}</span>
      </div>
    </header>
  );
}

export interface ViewTab<T extends string> {
  id: T;
  label: string;
  /** label on narrow screens */
  short: string;
  hint: string;
  /** short marker that something needs attention in a view that is not on screen */
  flag?: string | null;
}

/**
 * Switches between the console's views (ISA-101 display hierarchy: the operating overview first,
 * detail and diagnostics one click away). A WAI-ARIA tab list: arrow keys, Home and End move between views.
 */
export function ViewTabs<T extends string>(props: { views: ReadonlyArray<ViewTab<T>>; value: T; onChange: (v: T) => void }) {
  const refs = useRef<Array<HTMLButtonElement | null>>([]);
  const move = (to: number) => {
    const n = props.views.length;
    const i = (to + n) % n;
    props.onChange(props.views[i].id);
    refs.current[i]?.focus();
  };
  const at = props.views.findIndex((v) => v.id === props.value);
  return (
    <nav className="views" aria-label="Console views">
      <div
        role="tablist"
        aria-label="Console views"
        className="views-list"
        onKeyDown={(e) => {
          const keys: Record<string, number> = { ArrowRight: at + 1, ArrowLeft: at - 1, Home: 0, End: props.views.length - 1 };
          if (e.key in keys) {
            e.preventDefault();
            move(keys[e.key]);
          }
        }}
      >
        {props.views.map((v, i) => (
          <button
            key={v.id}
            ref={(el) => {
              refs.current[i] = el;
            }}
            type="button"
            role="tab"
            id={`view-tab-${v.id}`}
            aria-controls={`view-${v.id}`}
            aria-selected={v.id === props.value}
            tabIndex={v.id === props.value ? 0 : -1}
            title={v.hint}
            className={`view-tab ${v.id === props.value ? "view-tab-on" : ""}`}
            onClick={() => props.onChange(v.id)}
          >
            <span className="view-label">{v.label}</span>
            <span className="view-label-short" aria-hidden="true">
              {v.short}
            </span>
            {v.flag && (
              <span className="view-flag" aria-label={v.flag} title={v.flag}>
                !
              </span>
            )}
          </button>
        ))}
      </div>
    </nav>
  );
}

export interface Alarm {
  key: string;
  level: "high" | "med" | "info" | "normal";
  title: string;
  text: string;
  dismissable?: boolean;
}

/** Highest-priority condition first. Normal operation is shown in neutral grey. */
export function alarmFor(j: Junction | null, online: boolean | null, lastOkAt: number | null, retryAt: number | null, now: number): Alarm {
  if (online === false && DEMO)
    return {
      key: "nolink",
      level: "high",
      title: "IN-BROWSER INTERLOCK NOT RUNNING",
      text: "The demo interlock could not start in this tab (see the browser console). Reload the page, or reset the demo below. Commands are disabled.",
    };
  if (online === false)
    return {
      key: "nolink",
      level: "high",
      title: "NO LINK TO INTERLOCK SERVER",
      text: `Values frozen since ${clock(lastOkAt)}. Retrying${retryAt ? ` in ${duration(retryAt - Date.now())}` : ""}. Commands are disabled.`,
    };
  if (!j) return { key: "loading", level: "normal", title: "CONNECTING", text: "Loading junction state…" };
  if (j.mode === "DEGRADED") {
    const f = j.failsafe;
    const p = j.controller.pending_command;
    return {
      key: `fs-${f?.since}`,
      level: "high",
      title: "FAIL-SAFE · ALL RED COMMANDED",
      text: `${f?.reason.replace(/_/g, " ") ?? "unknown"} · ${duration(now - (f?.since ?? now))} ago. ${
        p
          ? `Waiting for the controller to confirm all-red (${p.command_id.replace(`${j.id}-`, "")}).`
          : f?.retry_at
            ? `Retry ${f.retries} in ${duration(f.retry_at - now)}.`
            : ""
      } Manual control is locked.`,
    };
  }
  if (j.mode === "EMERGENCY" && j.emergency.active) {
    const e = j.emergency.active;
    return {
      key: `em-${e.vehicle_id}`,
      level: "med",
      title: `EMERGENCY PREEMPTION · ${e.direction}`,
      text: `Vehicle ${e.vehicle_id}. ${
        e.hold_until ? `Green held ${duration(now - (e.hold_until - j.config.max_emergency_hold_ms))} of ${duration(j.config.max_emergency_hold_ms)}.` : "Clearing conflicting traffic."
      }${j.emergency.queue.length ? ` ${j.emergency.queue.length} more queued.` : ""}${j.manual ? " Manual override suspended." : ""}`,
    };
  }
  if (j.mode === "MANUAL" && j.manual)
    return {
      key: "manual",
      level: "info",
      title: `MANUAL OVERRIDE · ${PHASE_LABEL[j.manual.phase]} HELD`,
      text: `Requested ${j.manual.direction} by ${j.manual.operator_id ?? "unknown"}. Returns to automatic in ${duration(j.manual.expires_at - now)}.`,
    };
  return {
    key: "normal",
    level: "normal",
    title: "NORMAL",
    text: `Automatic control. Controller ${j.controller.status.toLowerCase()}, ${j.unsynced_approaches.length ? "confirming last command" : "all lamps confirmed"}.`,
  };
}

export function AlarmBanner({ alarm, rejection, onDismiss }: { alarm: Alarm; rejection: Alarm | null; onDismiss: () => void }) {
  const [acked, setAcked] = useState<Set<string>>(new Set());
  const shown = rejection ?? alarm;
  const unacked = shown.level !== "normal" && !acked.has(shown.key);
  return (
    <div className={`alarm alarm-${shown.level} ${unacked ? "alarm-unacked" : ""}`} role={shown.level === "high" ? "alert" : "status"}>
      <i className="alarm-mark" aria-hidden />
      <b>{shown.title}</b>
      <span>{shown.text}</span>
      <span className="alarm-actions">
        {unacked && (
          <button className="btn btn-small" onClick={() => setAcked((s) => new Set(s).add(shown.key))}>
            Acknowledge
          </button>
        )}
        {shown.dismissable && (
          <button className="btn btn-small" onClick={onDismiss}>
            Dismiss
          </button>
        )}
      </span>
    </div>
  );
}

/* --------------------------------------------------------- create junction */

export function CreateJunctionDialog({ open, onClose, onCreated, existing }: { open: boolean; onClose: () => void; onCreated: (j: Junction) => void; existing: string[] }) {
  const ref = useRef<HTMLDialogElement>(null);
  const nextLetter = String.fromCharCode(65 + existing.length);
  const [id, setId] = useState("");
  const [name, setName] = useState("");
  const [approaches, setApproaches] = useState<Direction[]>([...DIRECTIONS]);
  const [timing, setTiming] = useState({ yellow_ms: 5000, all_red_ms: 2000, min_green_ms: 10000, max_green_ms: 60000, manual_override_ttl_ms: 30000, ack_timeout_ms: 5000 });
  const [plc, setPlc] = useState<PlcMode>("AUTO_ACK");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) {
      setId(`junction-${nextLetter.toLowerCase()}`);
      setName(`Junction ${nextLetter}`);
      setApproaches([...DIRECTIONS]);
      setError(null);
      d.showModal();
    }
    if (!open && d.open) d.close();
  }, [open, nextLetter]);

  const toggle = (d: Direction) => setApproaches((a) => (a.includes(d) ? a.filter((x) => x !== d) : DIRECTIONS.filter((x) => x === d || a.includes(x))));
  const geometryOk = approaches.some((d) => PHASE_OF[d] === "NS") && approaches.some((d) => PHASE_OF[d] === "EW");

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const r = await api.createJunction({ id: id.trim(), name: name.trim(), approaches, ...timing, controller: { mode: plc } });
      onCreated(r.data);
    } catch (err) {
      setError(err instanceof ApiError ? `${err.code}: ${err.message}` : String(err));
    } finally {
      setBusy(false);
    }
  };

  const num = (k: keyof typeof timing, label: string, min: number, hint?: string) => (
    <Field label={label} hint={hint}>
      <input className="input input-num" type="number" min={min} step={500} value={timing[k]} onChange={(e) => setTiming((t) => ({ ...t, [k]: Number(e.target.value) }))} />
    </Field>
  );

  return (
    <dialog ref={ref} className="dialog" onClose={onClose} aria-label="Create junction">
      <form onSubmit={submit}>
        <header className="panel-head">
          <h2>New junction</h2>
          <span className="panel-meta mono">POST /api/junctions</span>
        </header>
        <div className="dialog-body">
          <div className="form-grid">
            <Field label="ID" hint="lowercase, digits, dashes">
              <input className="input" value={id} onChange={(e) => setId(e.target.value)} required pattern="[a-z0-9][a-z0-9\-]{1,38}[a-z0-9]" />
            </Field>
            <Field label="Name">
              <input className="input" value={name} onChange={(e) => setName(e.target.value)} required maxLength={60} />
            </Field>
          </div>
          <Field label="Approaches" hint={geometryOk ? `${approaches.length === 4 ? "Cross junction" : "T-junction"} · N/S and E/W stay separate conflict groups` : "Needs at least one N/S and one E/W approach"}>
            <div className="seg">
              {DIRECTIONS.map((d) => (
                <button type="button" key={d} className={approaches.includes(d) ? "on" : ""} onClick={() => toggle(d)} aria-pressed={approaches.includes(d)}>
                  {d}
                </button>
              ))}
            </div>
          </Field>
          <div className="form-grid three">
            {num("yellow_ms", "Yellow (ms)", 5000, "≥ 5000")}
            {num("all_red_ms", "All red (ms)", 2000, "≥ 2000")}
            {num("ack_timeout_ms", "ACK timeout (ms)", 500)}
            {num("min_green_ms", "Min green (ms)", 3000)}
            {num("max_green_ms", "Max green (ms)", 5000)}
            {num("manual_override_ttl_ms", "Override TTL (ms)", 5000)}
          </div>
          <Field label="Controller simulator">
            <select className="input" value={plc} onChange={(e) => setPlc(e.target.value as PlcMode)}>
              {PLC_MODES.map((m) => (
                <option key={m}>{m}</option>
              ))}
            </select>
          </Field>
          <p className="hint">New junctions start in fail-safe all-red and go green only after the controller confirms.</p>
          {error && <p className="note note-bad">{error}</p>}
        </div>
        <footer className="dialog-foot">
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn btn-primary" disabled={busy || !geometryOk}>
            {busy ? "Creating…" : "Create junction"}
          </button>
        </footer>
      </form>
    </dialog>
  );
}

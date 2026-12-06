import type { ReactNode } from "react";
import type { Signal } from "../api/types";

export function Panel(props: {
  title: string;
  meta?: ReactNode;
  className?: string;
  children: ReactNode;
  id?: string;
}) {
  return (
    <section className={`panel ${props.className ?? ""}`} id={props.id} aria-label={props.title}>
      <header className="panel-head">
        <h2>{props.title}</h2>
        {props.meta && <div className="panel-meta">{props.meta}</div>}
      </header>
      <div className="panel-body">{props.children}</div>
    </section>
  );
}

export function Segmented<T extends string>(props: {
  value: T;
  options: readonly T[];
  onChange: (v: T) => void;
  label: (v: T) => ReactNode;
  disabled?: (v: T) => boolean;
  name: string;
}) {
  return (
    <div className="seg" role="radiogroup" aria-label={props.name}>
      {props.options.map((o) => (
        <button
          key={o}
          type="button"
          role="radio"
          aria-checked={props.value === o}
          className={props.value === o ? "on" : ""}
          disabled={props.disabled?.(o)}
          onClick={() => props.onChange(o)}
        >
          {props.label(o)}
        </button>
      ))}
    </div>
  );
}

/** Small inline lamp used in tables. */
export function Lamp({ signal, hollow }: { signal: Signal; hollow?: boolean }) {
  return <i className={`lamp lamp-${signal.toLowerCase()} ${hollow ? "hollow" : ""}`} aria-hidden />;
}

export function Field(props: { label: string; children: ReactNode; hint?: ReactNode }) {
  return (
    <label className="field">
      <span className="field-label">{props.label}</span>
      {props.children}
      {props.hint && <span className="field-hint">{props.hint}</span>}
    </label>
  );
}

export function Note({ note }: { note?: { ok: boolean; status: number; code?: string; text: string } }) {
  if (!note) return null;
  return (
    <p className={`note ${note.ok ? "" : "note-bad"}`} role="status">
      <span className="mono">{note.status || "—"}</span> {note.ok ? note.text : `${note.code} · ${note.text}`}
    </p>
  );
}

export function Meter({ value, max, mark }: { value: number; max: number; mark?: number }) {
  const pct = max > 0 ? Math.max(0, Math.min(1, value / max)) : 0;
  return (
    <span className="meter" aria-hidden>
      <span className="meter-fill" style={{ width: `${pct * 100}%` }} />
      {mark !== undefined && max > 0 && <span className="meter-mark" style={{ left: `${Math.min(1, mark / max) * 100}%` }} />}
    </span>
  );
}

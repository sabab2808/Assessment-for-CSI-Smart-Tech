import type { Direction, Mode, Phase, Signals } from "../api/types";

const pad = (n: number, w = 2) => String(n).padStart(w, "0");

export function clock(ts: number | null | undefined, ms = false) {
  if (!ts) return "--:--:--";
  const d = new Date(ts);
  const base = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  return ms ? `${base}.${pad(d.getMilliseconds(), 3)}` : base;
}

/** 4.2 s / 1:05 / 12:30 */
export function duration(ms: number | null | undefined) {
  if (ms == null) return "—";
  const v = Math.max(0, ms);
  if (v < 10_000) return `${(v / 1000).toFixed(1)} s`;
  if (v < 60_000) return `${Math.floor(v / 1000)} s`;
  const s = Math.floor(v / 1000);
  return `${Math.floor(s / 60)}:${pad(s % 60)}`;
}

export const MODE_LABEL: Record<Mode, string> = {
  AUTOMATIC: "AUTOMATIC",
  MANUAL: "MANUAL",
  EMERGENCY: "EMERGENCY",
  DEGRADED: "FAIL-SAFE",
};

export const MODE_CODE: Record<Mode, string> = {
  AUTOMATIC: "AUTO",
  MANUAL: "MAN",
  EMERGENCY: "EMRG",
  DEGRADED: "FAIL",
};

export const PHASE_LABEL: Record<Phase, string> = { NS: "N/S", EW: "E/W" };

export const DIR_SHORT: Record<Direction, string> = { NORTH: "N", SOUTH: "S", EAST: "E", WEST: "W" };

export const VEHICLE_LABEL: Record<string, string> = {
  TRUCK: "Truck",
  FORKLIFT: "Forklift",
  EMPLOYEE_VEHICLE: "Employee",
  EMERGENCY: "Emergency",
};

/** N:G S:G E:R W:R */
export const signalsShort = (s: Signals) =>
  (["NORTH", "SOUTH", "EAST", "WEST"] as const).map((d) => `${DIR_SHORT[d]}:${s[d][0]}`).join(" ");

/** Shortens UUID-like ids for display; keeps readable ids intact. */
export const shortId = (id: string) => (/^[0-9a-f]{8}-[0-9a-f]{4}-/.test(id) ? id.slice(0, 8) : id);

/** Human summary of an audit payload, one line. */
export function summarize(payload: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(payload)) {
    if (v === null || v === undefined) continue;
    if (k === "signals" || k === "commanded" || k === "reported") {
      parts.push(`${k}=${signalsShort(v as Signals)}`);
      continue;
    }
    if (k === "scores" && typeof v === "object") {
      parts.push(`scores=${Object.entries(v as object).map(([p, n]) => `${p}:${n}`).join("/")}`);
      continue;
    }
    if (typeof v === "object") continue;
    if (k.endsWith("_ms") && typeof v === "number") parts.push(`${k.replace(/_ms$/, "")}=${duration(v)}`);
    else if (k.endsWith("_at") && typeof v === "number") parts.push(`${k}=${clock(v)}`);
    else parts.push(`${k}=${v}`);
  }
  return parts.join("  ");
}

export type Severity = "high" | "med" | "info" | "none";

export function severityOf(type: string): Severity {
  if (/FAILSAFE_ENTERED|SAFETY|NACK|OFFLINE|TIMEOUT|MISMATCH|FAILSAFE_RETRY/.test(type)) return "high";
  if (type.startsWith("EMERGENCY")) return "med";
  if (/MANUAL|REJECTED|RETURN_TO_AUTOMATIC/.test(type)) return "info";
  return "none";
}

/**
 * Idempotency keys. crypto.randomUUID only exists in secure contexts (https or
 * localhost), and an operator console is often opened over plain http on the
 * plant network, so fall back to getRandomValues, which is always available.
 */
export function uuid(): string {
  if (typeof crypto.randomUUID === "function" && globalThis.isSecureContext) return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

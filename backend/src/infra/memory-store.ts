import {
  DIRECTIONS,
  type AuditEntry,
  type Decision,
  type JunctionState,
  type Mode,
} from "../domain/engine.js";
import {
  STATS_EVENT_TYPES,
  VersionConflict,
  type AuditRow,
  type CommandLogRow,
  type CommitMeta,
  type ControllerProfile,
  type HistoryFilter,
  type JunctionStats,
  type SeenCommand,
  type SeenTelemetry,
  type StorePort,
} from "../application/ports.js";
import { GENESIS, chainInput } from "./audit-chain.js";

interface StoredAudit {
  id: number;
  junction_id: string;
  ts: number;
  state_version: number;
  event_type: string;
  direction: string | null;
  vehicle_id: string | null;
  command_id: string | null;
  mode_before: Mode;
  mode_after: Mode;
  /** JSON text, exactly as hashed */
  payload: string;
  prev_hash: string;
  hash: string;
}

interface StoredCommand {
  rowid: number;
  command_id: string;
  junction_id: string;
  stage: string;
  /** JSON text */
  signals: string;
  reason: string;
  status: string;
  sent_at: number;
  resolved_at: number | null;
}

/** Everything the store holds, as plain JSON so it can be saved and restored (the demo keeps it in sessionStorage). */
export interface MemoryData {
  format: 2;
  junctions: Array<{ id: string; name: string; created_at: number }>;
  states: Record<string, { version: number; snapshot: string; updated_at: number }>;
  profiles: Record<string, ControllerProfile & { updated_at: number }>;
  telemetry: Record<string, SeenTelemetry & { event_type: string; vehicle_id: string; vehicle_type: string; direction: string; sequence_no: number; event_ts: number }>;
  commands: Record<string, SeenCommand & { direction: string | null; ttl_ms: number | null; operator_id: string | null }>;
  controller: StoredCommand[];
  passages: Array<{ junction_id: string; vehicle_id: string; direction: string; vehicle_type: string; arrived_at: number; cleared_at: number; wait_ms: number }>;
  /** append-only; ids are 1..n in order, like the SQLite table's own AUTOINCREMENT sequence */
  audit: StoredAudit[];
}

export interface MemoryStoreOptions {
  /** SHA-256 of a string as lowercase hex; must be synchronous (see sha256.ts) */
  hash: (text: string) => string;
  /** a previously saved toJSON(); ignored if it is not this format */
  data?: unknown;
  /** called after every write, e.g. to save the data */
  onChange?: () => void;
}

const empty = (): MemoryData => ({
  format: 2,
  junctions: [],
  states: {},
  profiles: {},
  telemetry: {},
  commands: {},
  controller: [],
  passages: [],
  audit: [],
});

const isObject = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);
const isData = (x: unknown): x is MemoryData =>
  isObject(x) &&
  x.format === 2 &&
  [x.junctions, x.controller, x.passages, x.audit].every(Array.isArray) &&
  [x.states, x.profiles, x.telemetry, x.commands].every(isObject);

/** SQLite's ROUND(AVG(x)) for the non-negative values used here */
const roundAvg = (xs: number[]) => (xs.length ? Math.round(xs.reduce((a, b) => a + b, 0) / xs.length) : null);

function countBy<T>(rows: T[], key: (r: T) => string) {
  const m = new Map<string, T[]>();
  for (const r of rows) {
    const k = key(r);
    m.set(k, [...(m.get(k) ?? []), r]);
  }
  return [...m.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * In-memory implementation of the store port, for the in-browser demo. Same contract as the
 * SQLite store (infra/store.ts): same ordering, rounding, idempotency, optimistic version check
 * and audit hash chain; test/memory-store.test.ts runs both side by side.
 *
 * A commit checks everything that can refuse it (idempotency key, version) before it changes
 * anything, and prepares every row before the first write, so it is all-or-nothing like a transaction.
 * What it does not have is durability: the data lives in the page (and in sessionStorage, if the
 * caller saves toJSON()), not on a disk with a write-ahead log.
 */
export class MemoryStore implements StorePort {
  private d: MemoryData;
  private readonly hash: (text: string) => string;
  private readonly onChange: () => void;
  private tips = new Map<string, string>();

  constructor(opts: MemoryStoreOptions) {
    this.hash = opts.hash;
    this.onChange = opts.onChange ?? (() => {});
    this.d = isData(opts.data) ? opts.data : empty();
    for (const r of this.d.audit) this.tips.set(r.junction_id, r.hash);
  }

  /** The whole store as plain data, for saving. */
  toJSON(): MemoryData {
    return this.d;
  }

  /* ------------------------------------------------------------ junctions */

  createJunction(state: JunctionState, profile: ControllerProfile, now: number) {
    const c = state.config;
    if (this.junctionExists(c.id)) throw new Error(`Junction ${c.id} already exists`);
    this.d.junctions.push({ id: c.id, name: c.name, created_at: now });
    this.d.states[c.id] = { version: state.version, snapshot: JSON.stringify(state), updated_at: now };
    this.d.profiles[c.id] = { ...profile, updated_at: now };
    this.onChange();
  }

  junctionExists(id: string): boolean {
    return this.d.junctions.some((j) => j.id === id);
  }

  loadJunctions(): JunctionState[] {
    return [...this.d.junctions]
      .sort((a, b) => a.created_at - b.created_at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .flatMap((j) => (this.d.states[j.id] ? [JSON.parse(this.d.states[j.id].snapshot) as JunctionState] : []));
  }

  loadJunction(id: string): JunctionState | null {
    const s = this.d.states[id];
    return s ? (JSON.parse(s.snapshot) as JunctionState) : null;
  }

  /* ---------------------------------------------------------- idempotency */

  findTelemetry(eventId: string): SeenTelemetry | undefined {
    const t = this.d.telemetry[eventId];
    return t && { event_id: t.event_id, junction_id: t.junction_id, outcome: t.outcome, received_at: t.received_at };
  }

  findOperatorCommand(commandId: string): SeenCommand | undefined {
    const c = this.d.commands[commandId];
    return (
      c && {
        command_id: c.command_id,
        junction_id: c.junction_id,
        type: c.type,
        status: c.status,
        reason: c.reason,
        received_at: c.received_at,
      }
    );
  }

  /* --------------------------------------------------------------- commit */

  commit(prev: JunctionState, d: Decision, now: number, meta: CommitMeta = {}): boolean {
    const id = prev.config.id;
    const next = d.state;

    // 1. Everything that can refuse the commit, before anything is written.
    if (meta.telemetry && this.d.telemetry[meta.telemetry.eventId]) return false;
    if (meta.command && this.d.commands[meta.command.commandId]) return false;
    if (d.changed && this.d.states[id]?.version !== prev.version) throw new VersionConflict(id);

    // 2. Prepare every row.
    const t = meta.telemetry;
    const telemetry = t && {
      event_id: t.eventId,
      junction_id: id,
      event_type: t.eventType,
      vehicle_id: t.vehicleId,
      vehicle_type: t.vehicleType,
      direction: t.direction,
      sequence_no: t.sequence,
      event_ts: t.eventTs,
      received_at: now,
      outcome: d.outcome,
    };
    const c = meta.command;
    const command = c && {
      command_id: c.commandId,
      junction_id: id,
      type: c.type,
      direction: c.direction,
      ttl_ms: c.ttlMs,
      operator_id: c.operatorId,
      status: d.outcome === "REJECTED" ? "REJECTED" : d.outcome === "NOOP" ? "NOOP" : "ACCEPTED",
      reason: d.rejection?.code ?? null,
      received_at: now,
    };
    const state = d.changed ? { version: next.version, snapshot: JSON.stringify(next), updated_at: now } : null;
    const sent = d.changed
      ? d.effects.map((e) => ({
          command_id: e.commandId,
          junction_id: id,
          stage: e.stage,
          signals: JSON.stringify(e.signals),
          reason: e.reason,
          status: "SENT",
          sent_at: now,
          resolved_at: null,
        }))
      : [];
    const passages = d.changed
      ? d.passages.map((p) => ({
          junction_id: id,
          vehicle_id: p.vehicleId,
          direction: p.direction,
          vehicle_type: p.vehicleType,
          arrived_at: p.arrivedAt,
          cleared_at: p.clearedAt,
          wait_ms: Math.max(0, p.clearedAt - p.arrivedAt),
        }))
      : [];
    const audit = d.changed ? this.auditRows(id, now, next.version, d.modeBefore, next.mode, d.audit) : [];

    // 3. Write.
    if (telemetry) this.d.telemetry[telemetry.event_id] = telemetry;
    if (command) this.d.commands[command.command_id] = command;
    if (state) {
      this.d.states[id] = state;
      for (const u of d.commandUpdates)
        for (const r of this.d.controller)
          if (r.command_id === u.commandId && r.status === "SENT") {
            r.status = u.status;
            r.resolved_at = now;
          }
      for (const r of sent) this.d.controller.push({ rowid: this.d.controller.length + 1, ...r });
      this.d.passages.push(...passages);
      this.pushAudit(audit);
    }
    this.onChange();
    return true;
  }

  appendAudit(junctionId: string, now: number, version: number, mode: Mode, entries: AuditEntry[]) {
    this.pushAudit(this.auditRows(junctionId, now, version, mode, mode, entries));
    this.onChange();
  }

  private auditRows(junctionId: string, now: number, version: number, before: Mode, after: Mode, entries: AuditEntry[]) {
    let prev = this.tips.get(junctionId) ?? GENESIS;
    return entries.map((e) => {
      const row = {
        junction_id: junctionId,
        ts: now,
        state_version: version,
        event_type: e.type,
        direction: e.direction ?? null,
        vehicle_id: e.vehicleId ?? null,
        command_id: e.commandId ?? null,
        mode_before: before,
        mode_after: after,
        payload: JSON.stringify(e.detail ?? {}),
        prev_hash: prev,
        hash: "",
      };
      row.hash = this.hash(chainInput(prev, chainFields(row)));
      prev = row.hash;
      return row;
    });
  }

  private pushAudit(rows: Array<Omit<StoredAudit, "id">>) {
    for (const r of rows) {
      this.d.audit.push({ id: this.d.audit.length + 1, ...r });
      this.tips.set(r.junction_id, r.hash);
    }
  }

  /* -------------------------------------------------------------- history */

  history(junctionId: string, f: HistoryFilter): { items: AuditRow[]; next_cursor: number | null } {
    const items: AuditRow[] = [];
    for (let i = this.d.audit.length - 1; i >= 0 && items.length < f.limit; i--) {
      const r = this.d.audit[i];
      if (r.junction_id !== junctionId) continue;
      if (f.event_type?.length && !f.event_type.includes(r.event_type)) continue;
      if (f.direction && r.direction !== f.direction) continue;
      if (f.mode && r.mode_before !== f.mode && r.mode_after !== f.mode) continue;
      if (f.vehicle_id && r.vehicle_id !== f.vehicle_id) continue;
      if (f.from !== undefined && r.ts < f.from) continue;
      if (f.to !== undefined && r.ts > f.to) continue;
      if (f.cursor !== undefined && r.id >= f.cursor) continue;
      items.push({
        id: r.id,
        ts: r.ts,
        state_version: r.state_version,
        event_type: r.event_type,
        direction: r.direction,
        vehicle_id: r.vehicle_id,
        command_id: r.command_id,
        mode_before: r.mode_before,
        mode_after: r.mode_after,
        payload: JSON.parse(r.payload),
        hash: r.hash,
      });
    }
    return { items, next_cursor: items.length === f.limit ? items[items.length - 1].id : null };
  }

  historyFacets(junctionId: string) {
    const rows = this.d.audit.filter((r) => r.junction_id === junctionId);
    return {
      event_types: countBy(rows, (r) => r.event_type).map(([event_type, rs]) => ({ event_type, count: rs.length })),
      total: rows.length,
    };
  }

  verifyAudit(junctionId: string) {
    let prev = GENESIS;
    let checked = 0;
    for (const r of this.d.audit) {
      if (r.junction_id !== junctionId) continue;
      if (r.prev_hash !== prev || r.hash !== this.hash(chainInput(prev, chainFields(r))))
        return { valid: false, checked, first_invalid_id: r.id };
      prev = r.hash;
      checked++;
    }
    return { valid: true, checked, first_invalid_id: null };
  }

  /* ----------------------------------------------------------- controller */

  getProfile(junctionId: string): ControllerProfile | null {
    const p = this.d.profiles[junctionId];
    return p ? { mode: p.mode, latency_ms: p.latency_ms, delay_ms: p.delay_ms } : null;
  }

  setProfile(junctionId: string, p: ControllerProfile, now: number) {
    this.d.profiles[junctionId] = { mode: p.mode, latency_ms: p.latency_ms, delay_ms: p.delay_ms, updated_at: now };
    this.onChange();
  }

  controllerCommands(junctionId: string, limit: number): CommandLogRow[] {
    return this.d.controller
      .filter((r) => r.junction_id === junctionId)
      .sort((a, b) => b.sent_at - a.sent_at || b.rowid - a.rowid)
      .slice(0, limit)
      .map((r) => ({
        command_id: r.command_id,
        stage: r.stage,
        signals: JSON.parse(r.signals),
        reason: r.reason,
        status: r.status,
        sent_at: r.sent_at,
        resolved_at: r.resolved_at,
        latency_ms: r.resolved_at === null ? null : r.resolved_at - r.sent_at,
      }));
  }

  /* ---------------------------------------------------------------- stats */

  stats(junctionId: string, since: number): JunctionStats {
    const passages = this.d.passages.filter((p) => p.junction_id === junctionId && p.cleared_at >= since);
    const commands = this.d.controller.filter((r) => r.junction_id === junctionId && r.sent_at >= since);
    const telemetry = Object.values(this.d.telemetry).filter((t) => t.junction_id === junctionId && t.received_at >= since);
    const counted = new Set<string>(STATS_EVENT_TYPES);
    const events = this.d.audit.filter((r) => r.junction_id === junctionId && r.ts >= since && counted.has(r.event_type));
    return {
      by_direction: DIRECTIONS.map((direction) => {
        const ps = passages.filter((p) => p.direction === direction);
        return {
          direction,
          passed: ps.length,
          avg_wait_ms: roundAvg(ps.map((p) => p.wait_ms)),
          max_wait_ms: ps.length ? Math.max(...ps.map((p) => p.wait_ms)) : null,
        };
      }),
      by_vehicle_type: countBy(passages, (p) => p.vehicle_type)
        .map(([vehicle_type, ps]) => ({
          vehicle_type: vehicle_type as JunctionStats["by_vehicle_type"][number]["vehicle_type"],
          passed: ps.length,
          avg_wait_ms: roundAvg(ps.map((p) => p.wait_ms)),
        }))
        .sort((a, b) => b.passed - a.passed), // stable: ties stay in vehicle_type order, as in the SQL
      controller_commands: countBy(commands, (r) => r.status).map(([status, rs]) => ({
        status,
        count: rs.length,
        avg_latency_ms: status === "ACKED" ? roundAvg(rs.map((r) => (r.resolved_at ?? r.sent_at) - r.sent_at)) : null,
      })),
      telemetry_outcomes: countBy(telemetry, (t) => t.outcome).map(([outcome, ts]) => ({ outcome, count: ts.length })),
      events: Object.fromEntries(countBy(events, (r) => r.event_type).map(([type, rs]) => [type, rs.length])),
    };
  }
}

/** The hashed fields of a row, in the order the SQLite store hashes them. */
const chainFields = (r: Omit<StoredAudit, "id" | "prev_hash" | "hash">) => [
  r.junction_id,
  r.ts,
  r.state_version,
  r.event_type,
  r.direction,
  r.vehicle_id,
  r.command_id,
  r.mode_before,
  r.mode_after,
  r.payload,
];

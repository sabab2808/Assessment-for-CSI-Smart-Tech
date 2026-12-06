import { createHash } from "node:crypto";
import type { StatementSync } from "node:sqlite";
import {
  DIRECTIONS,
  type AuditEntry,
  type Decision,
  type JunctionState,
  type Mode,
} from "../domain/engine.js";
import type { CommitMeta, ControllerProfile } from "../application/ports.js";
import { transaction, type Db } from "./database.js";

export class VersionConflict extends Error {
  constructor(junctionId: string) {
    super(`State of ${junctionId} changed underneath this writer`);
    this.name = "VersionConflict";
  }
}

export interface HistoryFilter {
  event_type?: string[];
  direction?: string;
  mode?: string;
  vehicle_id?: string;
  from?: number;
  to?: number;
  cursor?: number;
  limit: number;
}

export interface AuditRow {
  id: number;
  ts: number;
  state_version: number;
  event_type: string;
  direction: string | null;
  vehicle_id: string | null;
  command_id: string | null;
  mode_before: Mode;
  mode_after: Mode;
  payload: Record<string, unknown>;
  hash: string;
}

const GENESIS = "GENESIS";

const hashRow = (prev: string, fields: unknown[]) =>
  createHash("sha256")
    .update([prev, ...fields].map((f) => (f == null ? "" : String(f))).join("|"))
    .digest("hex");

type Row = Record<string, any>;

/**
 * All SQL lives here. Every state change goes through commit(), which writes the
 * idempotency key, the state row (optimistic version check), the vehicle rows,
 * the controller command log and the audit rows in one transaction.
 */
export class InterlockStore {
  private statements = new Map<string, StatementSync>();
  private lastHash = new Map<string, string>();

  constructor(readonly db: Db) {}

  private q(sql: string): StatementSync {
    let s = this.statements.get(sql);
    if (!s) {
      s = this.db.prepare(sql);
      this.statements.set(sql, s);
    }
    return s;
  }

  /* ------------------------------------------------------------ junctions */

  createJunction(state: JunctionState, profile: ControllerProfile, now: number) {
    transaction(this.db, () => {
      const c = state.config;
      this.q(
        "INSERT INTO junctions (id, name, approaches, config, created_at) VALUES (?, ?, ?, ?, ?)",
      ).run(c.id, c.name, JSON.stringify(c.approaches), JSON.stringify(c), now);
      this.q(
        `INSERT INTO junction_state (junction_id, version, mode, stage, active_phase, next_phase,
           controller_status, pending_command, desired_signals, actual_signals,
           queue_north, queue_south, queue_east, queue_west, snapshot, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(c.id, ...this.stateColumns(state), now);
      this.setProfile(c.id, profile, now);
    });
  }

  junctionExists(id: string): boolean {
    return !!this.q("SELECT 1 FROM junctions WHERE id = ?").get(id);
  }

  loadJunctions(): JunctionState[] {
    return this.q(
      `SELECT s.snapshot FROM junction_state s JOIN junctions j ON j.id = s.junction_id
       ORDER BY j.created_at, j.id`,
    )
      .all()
      .map((r: Row) => JSON.parse(r.snapshot) as JunctionState);
  }

  loadJunction(id: string): JunctionState | null {
    const r = this.q("SELECT snapshot FROM junction_state WHERE junction_id = ?").get(id) as Row | undefined;
    return r ? (JSON.parse(r.snapshot) as JunctionState) : null;
  }

  private stateColumns(s: JunctionState) {
    return [
      s.version,
      s.mode,
      s.stage,
      s.activePhase,
      s.nextPhase,
      s.controller.status,
      s.controller.pending?.id ?? null,
      JSON.stringify(s.desired),
      JSON.stringify(s.actual),
      s.queues.NORTH,
      s.queues.SOUTH,
      s.queues.EAST,
      s.queues.WEST,
      JSON.stringify(s),
    ] as const;
  }

  /* ---------------------------------------------------------- idempotency */

  findTelemetry(eventId: string) {
    return this.q(
      "SELECT event_id, junction_id, outcome, received_at FROM telemetry_events WHERE event_id = ?",
    ).get(eventId) as
      | { event_id: string; junction_id: string; outcome: string; received_at: number }
      | undefined;
  }

  findOperatorCommand(commandId: string) {
    return this.q(
      "SELECT command_id, junction_id, type, status, reason, received_at FROM operator_commands WHERE command_id = ?",
    ).get(commandId) as
      | { command_id: string; junction_id: string; type: string; status: string; reason: string | null; received_at: number }
      | undefined;
  }

  /* --------------------------------------------------------------- commit */

  /** Returns false when the idempotency key was already used (a concurrent duplicate won). */
  commit(prev: JunctionState, d: Decision, now: number, meta: CommitMeta = {}): boolean {
    const id = prev.config.id;
    const next = d.state;
    let tipHash: string | null = null;
    const ok = transaction(this.db, () => {
      if (meta.telemetry) {
        const t = meta.telemetry;
        const r = this.q(
          `INSERT OR IGNORE INTO telemetry_events (event_id, junction_id, event_type, vehicle_id,
             vehicle_type, direction, sequence_no, event_ts, received_at, outcome)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(t.eventId, id, t.eventType, t.vehicleId, t.vehicleType, t.direction, t.sequence, t.eventTs, now, d.outcome);
        if (Number(r.changes) === 0) return false;
      }
      if (meta.command) {
        const c = meta.command;
        const status = d.outcome === "REJECTED" ? "REJECTED" : d.outcome === "NOOP" ? "NOOP" : "ACCEPTED";
        const r = this.q(
          `INSERT OR IGNORE INTO operator_commands (command_id, junction_id, type, direction, ttl_ms,
             operator_id, status, reason, received_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(c.commandId, id, c.type, c.direction, c.ttlMs, c.operatorId, status, d.rejection?.code ?? null, now);
        if (Number(r.changes) === 0) return false;
      }
      if (!d.changed) return true;

      const updated = this.q(
        `UPDATE junction_state SET version = ?, mode = ?, stage = ?, active_phase = ?, next_phase = ?,
           controller_status = ?, pending_command = ?, desired_signals = ?, actual_signals = ?,
           queue_north = ?, queue_south = ?, queue_east = ?, queue_west = ?, snapshot = ?, updated_at = ?
         WHERE junction_id = ? AND version = ?`,
      ).run(...this.stateColumns(next), now, id, prev.version);
      if (Number(updated.changes) !== 1) throw new VersionConflict(id);

      for (const vid of Object.keys(prev.vehicles))
        if (!next.vehicles[vid])
          this.q("DELETE FROM vehicles_present WHERE junction_id = ? AND vehicle_id = ?").run(id, vid);
      for (const [vid, v] of Object.entries(next.vehicles)) {
        const before = prev.vehicles[vid];
        if (before && before.sequence === v.sequence && before.direction === v.direction) continue;
        this.q(
          `INSERT INTO vehicles_present (junction_id, vehicle_id, direction, vehicle_type, sequence_no, arrived_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT (junction_id, vehicle_id) DO UPDATE SET
             direction = excluded.direction, vehicle_type = excluded.vehicle_type, sequence_no = excluded.sequence_no`,
        ).run(id, vid, v.direction, v.type, v.sequence, v.arrivedAt);
      }

      for (const u of d.commandUpdates)
        this.q(
          "UPDATE controller_commands SET status = ?, resolved_at = ? WHERE command_id = ? AND status = 'SENT'",
        ).run(u.status, now, u.commandId);
      for (const e of d.effects)
        this.q(
          `INSERT INTO controller_commands (command_id, junction_id, stage, signals, reason, status, sent_at)
           VALUES (?, ?, ?, ?, ?, 'SENT', ?)`,
        ).run(e.commandId, id, e.stage, JSON.stringify(e.signals), e.reason, now);

      for (const p of d.passages)
        this.q(
          `INSERT INTO vehicle_passages (junction_id, vehicle_id, direction, vehicle_type, arrived_at, cleared_at, wait_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        ).run(id, p.vehicleId, p.direction, p.vehicleType, p.arrivedAt, p.clearedAt, Math.max(0, p.clearedAt - p.arrivedAt));

      tipHash = this.insertAudit(id, now, next.version, d.modeBefore, next.mode, d.audit);
      return true;
    });
    if (ok && tipHash) this.lastHash.set(id, tipHash);
    return ok;
  }

  /** Audit outside a decision, e.g. a blocked safety violation. */
  appendAudit(junctionId: string, now: number, version: number, mode: Mode, entries: AuditEntry[]) {
    const tip = transaction(this.db, () => this.insertAudit(junctionId, now, version, mode, mode, entries));
    if (tip) this.lastHash.set(junctionId, tip);
  }

  private tip(junctionId: string): string {
    let h = this.lastHash.get(junctionId);
    if (!h) {
      const r = this.q("SELECT hash FROM audit_log WHERE junction_id = ? ORDER BY id DESC LIMIT 1").get(junctionId) as Row | undefined;
      h = r?.hash ?? GENESIS;
    }
    return h!;
  }

  private insertAudit(
    junctionId: string,
    now: number,
    version: number,
    modeBefore: Mode,
    modeAfter: Mode,
    entries: AuditEntry[],
  ): string | null {
    if (!entries.length) return null;
    let prev = this.tip(junctionId);
    const ins = this.q(
      `INSERT INTO audit_log (junction_id, ts, state_version, event_type, direction, vehicle_id, command_id,
         mode_before, mode_after, payload, prev_hash, hash)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const e of entries) {
      const fields = [
        junctionId,
        now,
        version,
        e.type,
        e.direction ?? null,
        e.vehicleId ?? null,
        e.commandId ?? null,
        modeBefore,
        modeAfter,
        JSON.stringify(e.detail ?? {}),
      ] as const;
      const hash = hashRow(prev, [...fields]);
      ins.run(...fields, prev, hash);
      prev = hash;
    }
    return prev;
  }

  /* -------------------------------------------------------------- history */

  history(junctionId: string, f: HistoryFilter): { items: AuditRow[]; next_cursor: number | null } {
    const where = ["junction_id = ?"];
    const args: Array<string | number> = [junctionId];
    if (f.event_type?.length) {
      where.push(`event_type IN (${f.event_type.map(() => "?").join(",")})`);
      args.push(...f.event_type);
    }
    if (f.direction) {
      where.push("direction = ?");
      args.push(f.direction);
    }
    if (f.mode) {
      where.push("(mode_before = ? OR mode_after = ?)");
      args.push(f.mode, f.mode);
    }
    if (f.vehicle_id) {
      where.push("vehicle_id = ?");
      args.push(f.vehicle_id);
    }
    if (f.from !== undefined) {
      where.push("ts >= ?");
      args.push(f.from);
    }
    if (f.to !== undefined) {
      where.push("ts <= ?");
      args.push(f.to);
    }
    if (f.cursor !== undefined) {
      where.push("id < ?");
      args.push(f.cursor);
    }
    const rows = this.db
      .prepare(
        `SELECT id, ts, state_version, event_type, direction, vehicle_id, command_id, mode_before, mode_after, payload, hash
         FROM audit_log WHERE ${where.join(" AND ")} ORDER BY id DESC LIMIT ?`,
      )
      .all(...args, f.limit) as Row[];
    const items = rows.map((r) => ({ ...r, payload: JSON.parse(r.payload) }) as AuditRow);
    return {
      items,
      next_cursor: items.length === f.limit ? items[items.length - 1].id : null,
    };
  }

  historyFacets(junctionId: string) {
    return {
      event_types: this.q(
        "SELECT event_type, COUNT(*) AS count FROM audit_log WHERE junction_id = ? GROUP BY event_type ORDER BY event_type",
      ).all(junctionId),
      total: Number((this.q("SELECT COUNT(*) AS n FROM audit_log WHERE junction_id = ?").get(junctionId) as Row).n),
    };
  }

  /** Recompute the hash chain. Any edited, inserted or removed row breaks it. */
  verifyAudit(junctionId: string) {
    let prev = GENESIS;
    let checked = 0;
    for (const r of this.q(
      `SELECT id, junction_id, ts, state_version, event_type, direction, vehicle_id, command_id,
              mode_before, mode_after, payload, prev_hash, hash
       FROM audit_log WHERE junction_id = ? ORDER BY id`,
    ).all(junctionId) as Row[]) {
      const expected = hashRow(prev, [
        r.junction_id, r.ts, r.state_version, r.event_type, r.direction, r.vehicle_id,
        r.command_id, r.mode_before, r.mode_after, r.payload,
      ]);
      if (r.prev_hash !== prev || r.hash !== expected)
        return { valid: false, checked, first_invalid_id: Number(r.id) };
      prev = r.hash;
      checked++;
    }
    return { valid: true, checked, first_invalid_id: null };
  }

  /* ----------------------------------------------------------- controller */

  getProfile(junctionId: string): ControllerProfile | null {
    const r = this.q("SELECT mode, latency_ms, delay_ms FROM controller_profiles WHERE junction_id = ?").get(junctionId) as Row | undefined;
    return r ? { mode: r.mode, latency_ms: Number(r.latency_ms), delay_ms: Number(r.delay_ms) } : null;
  }

  setProfile(junctionId: string, p: ControllerProfile, now: number) {
    this.q(
      `INSERT INTO controller_profiles (junction_id, mode, latency_ms, delay_ms, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (junction_id) DO UPDATE SET mode = excluded.mode, latency_ms = excluded.latency_ms,
         delay_ms = excluded.delay_ms, updated_at = excluded.updated_at`,
    ).run(junctionId, p.mode, p.latency_ms, p.delay_ms, now);
  }

  controllerCommands(junctionId: string, limit: number) {
    return (
      this.q(
        `SELECT command_id, stage, signals, reason, status, sent_at, resolved_at,
                CASE WHEN resolved_at IS NULL THEN NULL ELSE resolved_at - sent_at END AS latency_ms
         FROM controller_commands WHERE junction_id = ? ORDER BY sent_at DESC, rowid DESC LIMIT ?`,
      ).all(junctionId, limit) as Row[]
    ).map((r) => ({ ...r, signals: JSON.parse(r.signals) }));
  }

  /* ---------------------------------------------------------------- stats */

  stats(junctionId: string, since: number) {
    const byDirection = this.q(
      `SELECT direction, COUNT(*) AS passed, CAST(ROUND(AVG(wait_ms)) AS INTEGER) AS avg_wait_ms, MAX(wait_ms) AS max_wait_ms
       FROM vehicle_passages WHERE junction_id = ? AND cleared_at >= ? GROUP BY direction`,
    ).all(junctionId, since) as Row[];
    const byType = this.q(
      `SELECT vehicle_type, COUNT(*) AS passed, CAST(ROUND(AVG(wait_ms)) AS INTEGER) AS avg_wait_ms
       FROM vehicle_passages WHERE junction_id = ? AND cleared_at >= ? GROUP BY vehicle_type ORDER BY passed DESC`,
    ).all(junctionId, since);
    const controller = this.q(
      `SELECT status, COUNT(*) AS count,
              CAST(ROUND(AVG(CASE WHEN status = 'ACKED' THEN resolved_at - sent_at END)) AS INTEGER) AS avg_latency_ms
       FROM controller_commands WHERE junction_id = ? AND sent_at >= ? GROUP BY status`,
    ).all(junctionId, since);
    const events = this.q(
      `SELECT event_type, COUNT(*) AS count FROM audit_log
       WHERE junction_id = ? AND ts >= ? AND event_type IN
         ('PHASE_CHANGE_STARTED','FAILSAFE_ENTERED','EMERGENCY_PREEMPTION_STARTED','MANUAL_OVERRIDE_ACCEPTED',
          'COMMAND_REJECTED','TELEMETRY_STALE','LATE_ARRIVAL_IGNORED','CONTROLLER_TIMEOUT','SIGNAL_MISMATCH')
       GROUP BY event_type`,
    ).all(junctionId, since) as Row[];
    const telemetry = this.q(
      `SELECT outcome, COUNT(*) AS count FROM telemetry_events WHERE junction_id = ? AND received_at >= ? GROUP BY outcome`,
    ).all(junctionId, since);
    return {
      by_direction: DIRECTIONS.map(
        (d) => byDirection.find((r) => r.direction === d) ?? { direction: d, passed: 0, avg_wait_ms: null, max_wait_ms: null },
      ),
      by_vehicle_type: byType,
      controller_commands: controller,
      telemetry_outcomes: telemetry,
      events: Object.fromEntries(events.map((r) => [r.event_type, Number(r.count)])),
    };
  }
}

/**
 * SQLite through Node's built-in driver (node:sqlite). No native addon to compile,
 * so the project runs on any Node >= 22.13 without build tools.
 */
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

export type Db = DatabaseSync;

interface Migration {
  version: number;
  name: string;
  sql: string;
}

const DIRECTION_CHECK = "('NORTH','SOUTH','EAST','WEST')";
const VEHICLE_CHECK = "('EMERGENCY','TRUCK','FORKLIFT','EMPLOYEE_VEHICLE')";

/** Append-only list. Never edit a shipped migration; add a new one. */
export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: "initial_schema",
    sql: `
CREATE TABLE junctions (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  approaches  TEXT NOT NULL,
  config      TEXT NOT NULL,
  created_at  INTEGER NOT NULL
);

CREATE TABLE junction_state (
  junction_id       TEXT PRIMARY KEY REFERENCES junctions(id),
  version           INTEGER NOT NULL CHECK (version >= 0),
  mode              TEXT NOT NULL CHECK (mode IN ('AUTOMATIC','MANUAL','EMERGENCY','DEGRADED')),
  stage             TEXT NOT NULL CHECK (stage IN ('GREEN','YELLOW','ALL_RED')),
  active_phase      TEXT NOT NULL CHECK (active_phase IN ('NS','EW')),
  next_phase        TEXT CHECK (next_phase IN ('NS','EW')),
  controller_status TEXT NOT NULL CHECK (controller_status IN ('ONLINE','OFFLINE','UNKNOWN')),
  pending_command   TEXT,
  desired_signals   TEXT NOT NULL,
  actual_signals    TEXT NOT NULL,
  queue_north       INTEGER NOT NULL CHECK (queue_north >= 0),
  queue_south       INTEGER NOT NULL CHECK (queue_south >= 0),
  queue_east        INTEGER NOT NULL CHECK (queue_east >= 0),
  queue_west        INTEGER NOT NULL CHECK (queue_west >= 0),
  snapshot          TEXT NOT NULL,
  updated_at        INTEGER NOT NULL
);

CREATE TABLE vehicles_present (
  junction_id  TEXT NOT NULL REFERENCES junctions(id),
  vehicle_id   TEXT NOT NULL,
  direction    TEXT NOT NULL CHECK (direction IN ${DIRECTION_CHECK}),
  vehicle_type TEXT NOT NULL CHECK (vehicle_type IN ${VEHICLE_CHECK}),
  sequence_no  INTEGER NOT NULL,
  arrived_at   INTEGER NOT NULL,
  PRIMARY KEY (junction_id, vehicle_id)
);

CREATE TABLE telemetry_events (
  event_id     TEXT PRIMARY KEY,
  junction_id  TEXT NOT NULL REFERENCES junctions(id),
  event_type   TEXT NOT NULL CHECK (event_type IN ('VEHICLE_ARRIVED','VEHICLE_CLEARED')),
  vehicle_id   TEXT NOT NULL,
  vehicle_type TEXT NOT NULL CHECK (vehicle_type IN ${VEHICLE_CHECK}),
  direction    TEXT NOT NULL CHECK (direction IN ${DIRECTION_CHECK}),
  sequence_no  INTEGER NOT NULL CHECK (sequence_no >= 0),
  event_ts     INTEGER NOT NULL,
  received_at  INTEGER NOT NULL,
  outcome      TEXT NOT NULL
);
CREATE INDEX telemetry_by_vehicle ON telemetry_events (junction_id, vehicle_id, sequence_no);

CREATE TABLE operator_commands (
  command_id  TEXT PRIMARY KEY,
  junction_id TEXT NOT NULL REFERENCES junctions(id),
  type        TEXT NOT NULL CHECK (type IN ('MANUAL_GREEN_REQUEST','RETURN_TO_AUTOMATIC')),
  direction   TEXT CHECK (direction IN ${DIRECTION_CHECK}),
  ttl_ms      INTEGER,
  operator_id TEXT,
  status      TEXT NOT NULL CHECK (status IN ('ACCEPTED','NOOP','REJECTED')),
  reason      TEXT,
  received_at INTEGER NOT NULL
);
CREATE INDEX operator_commands_by_junction ON operator_commands (junction_id, received_at);

CREATE TABLE controller_commands (
  command_id  TEXT PRIMARY KEY,
  junction_id TEXT NOT NULL REFERENCES junctions(id),
  stage       TEXT NOT NULL CHECK (stage IN ('GREEN','YELLOW','ALL_RED')),
  signals     TEXT NOT NULL,
  reason      TEXT NOT NULL,
  status      TEXT NOT NULL CHECK (status IN ('SENT','ACKED','NACKED','OFFLINE','TIMED_OUT','SUPERSEDED','ABANDONED')),
  sent_at     INTEGER NOT NULL,
  resolved_at INTEGER
);
CREATE INDEX controller_commands_by_junction ON controller_commands (junction_id, sent_at);

CREATE TABLE controller_profiles (
  junction_id TEXT PRIMARY KEY REFERENCES junctions(id),
  mode        TEXT NOT NULL CHECK (mode IN ('AUTO_ACK','DELAYED_ACK','NACK','OFFLINE','STUCK','MANUAL')),
  latency_ms  INTEGER NOT NULL CHECK (latency_ms >= 0),
  delay_ms    INTEGER NOT NULL CHECK (delay_ms >= 0),
  updated_at  INTEGER NOT NULL
);

CREATE TABLE vehicle_passages (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  junction_id  TEXT NOT NULL REFERENCES junctions(id),
  vehicle_id   TEXT NOT NULL,
  direction    TEXT NOT NULL CHECK (direction IN ${DIRECTION_CHECK}),
  vehicle_type TEXT NOT NULL CHECK (vehicle_type IN ${VEHICLE_CHECK}),
  arrived_at   INTEGER NOT NULL,
  cleared_at   INTEGER NOT NULL,
  wait_ms      INTEGER NOT NULL CHECK (wait_ms >= 0)
);
CREATE INDEX passages_by_time ON vehicle_passages (junction_id, cleared_at);

CREATE TABLE audit_log (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  junction_id   TEXT NOT NULL REFERENCES junctions(id),
  ts            INTEGER NOT NULL,
  state_version INTEGER NOT NULL,
  event_type    TEXT NOT NULL,
  direction     TEXT CHECK (direction IN ${DIRECTION_CHECK}),
  vehicle_id    TEXT,
  command_id    TEXT,
  mode_before   TEXT NOT NULL,
  mode_after    TEXT NOT NULL,
  payload       TEXT NOT NULL,
  prev_hash     TEXT NOT NULL,
  hash          TEXT NOT NULL
);
CREATE INDEX audit_by_junction ON audit_log (junction_id, id);
CREATE INDEX audit_by_type ON audit_log (junction_id, event_type, id);
CREATE INDEX audit_by_direction ON audit_log (junction_id, direction, id);
CREATE INDEX audit_by_mode ON audit_log (junction_id, mode_after, id);

CREATE TRIGGER audit_log_no_update BEFORE UPDATE ON audit_log
BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
CREATE TRIGGER audit_log_no_delete BEFORE DELETE ON audit_log
BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
CREATE TRIGGER telemetry_no_update BEFORE UPDATE ON telemetry_events
BEGIN SELECT RAISE(ABORT, 'telemetry_events is append-only'); END;
`,
  },
];

export function defaultDbPath(): string {
  return process.env.DB_PATH ?? join(process.cwd(), "data", "interlock.db");
}

export function openDatabase(path = defaultDbPath()): Db {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;
  `);
  migrate(db);
  return db;
}

function migrate(db: Db) {
  const legacy = db
    .prepare(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='junction_state'",
    )
    .get();
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version    INTEGER PRIMARY KEY,
    name       TEXT NOT NULL,
    applied_at INTEGER NOT NULL
  )`);
  const applied = new Set(
    db
      .prepare("SELECT version FROM schema_migrations")
      .all()
      .map((r) => Number(r.version)),
  );
  if (legacy && applied.size === 0)
    throw new Error(
      "This database file uses the pre-migration schema. Point DB_PATH at a new file or delete the old one.",
    );
  for (const m of MIGRATIONS) {
    if (applied.has(m.version)) continue;
    transaction(db, () => {
      db.exec(m.sql);
      db.prepare(
        "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)",
      ).run(m.version, m.name, Date.now());
    });
  }
}

/** BEGIN IMMEDIATE takes the write lock up front, so a second process can't interleave. */
export function transaction<T>(db: Db, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

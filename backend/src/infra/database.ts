import Database from "better-sqlite3";
import { createState, type Config, type State } from "../domain/engine.js";
export const db = new Database(process.env.DB_PATH ?? "factory.db");
db.pragma("journal_mode = WAL");
db.exec(
  `CREATE TABLE IF NOT EXISTS junctions(id TEXT PRIMARY KEY, config TEXT NOT NULL); CREATE TABLE IF NOT EXISTS junction_state(id TEXT PRIMARY KEY, snapshot TEXT NOT NULL, version INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS vehicles_present(junction_id TEXT NOT NULL,vehicle_id TEXT NOT NULL,direction TEXT NOT NULL,vehicle_type TEXT NOT NULL,sequence_no INTEGER NOT NULL,PRIMARY KEY(junction_id,vehicle_id)); CREATE TABLE IF NOT EXISTS processed_events(event_id TEXT PRIMARY KEY); CREATE TABLE IF NOT EXISTS commands(command_id TEXT PRIMARY KEY,junction_id TEXT NOT NULL,created_at INTEGER NOT NULL,payload TEXT NOT NULL,status TEXT NOT NULL); CREATE TABLE IF NOT EXISTS audit_log(id INTEGER PRIMARY KEY AUTOINCREMENT,junction_id TEXT,ts INTEGER,event_type TEXT,payload TEXT,mode_before TEXT,mode_after TEXT);`,
);
const auditColumns = new Set(
  (db.pragma("table_info(audit_log)") as Array<{ name: string }>).map(
    (c) => c.name,
  ),
);
if (!auditColumns.has("mode_before"))
  db.exec("ALTER TABLE audit_log ADD COLUMN mode_before TEXT");
if (!auditColumns.has("mode_after"))
  db.exec("ALTER TABLE audit_log ADD COLUMN mode_after TEXT");
db.exec(
  `CREATE TRIGGER IF NOT EXISTS audit_no_update BEFORE UPDATE ON audit_log BEGIN SELECT RAISE(ABORT,'audit is append only'); END; CREATE TRIGGER IF NOT EXISTS audit_no_delete BEFORE DELETE ON audit_log BEGIN SELECT RAISE(ABORT,'audit is append only'); END;`,
);
export function save(
  s: State,
  processedEventId?: string,
  command?: { commandId: string; payload: unknown },
): boolean {
  const auditEntries = [...s.audit];
  const tx = db.transaction(() => {
    if (processedEventId) {
      const inserted = db
        .prepare("INSERT OR IGNORE INTO processed_events(event_id) VALUES(?)")
        .run(processedEventId);
      if (inserted.changes === 0) return false;
    }
    const current = db
      .prepare("SELECT version FROM junction_state WHERE id=?")
      .get(s.config.id) as { version: number } | undefined;
    if (current && current.version !== s.version - 1)
      throw new Error("VERSION_CONFLICT");
    db.prepare(
      "INSERT INTO junctions(id,config) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET config=excluded.config",
    ).run(s.config.id, JSON.stringify(s.config));
    db.prepare(
      "INSERT INTO junction_state(id,snapshot,version) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET snapshot=excluded.snapshot,version=excluded.version",
    ).run(
      s.config.id,
      JSON.stringify({ ...s, seen: [...s.seen], audit: [] }),
      s.version,
    );
    const audit = db.prepare(
      "INSERT INTO audit_log(junction_id,ts,event_type,payload,mode_before,mode_after) VALUES(?,?,?,?,?,?)",
    );
    for (const a of auditEntries)
      audit.run(
        s.config.id,
        a.at,
        a.type,
        JSON.stringify(a.detail ?? {}),
        a.modeBefore,
        a.modeAfter,
      );
    for (const [id, v] of Object.entries(s.vehicles))
      db.prepare(
        "INSERT INTO vehicles_present(junction_id,vehicle_id,direction,vehicle_type,sequence_no) VALUES(?,?,?,?,?) ON CONFLICT(junction_id,vehicle_id) DO UPDATE SET direction=excluded.direction,vehicle_type=excluded.vehicle_type,sequence_no=excluded.sequence_no",
      ).run(s.config.id, id, v.direction, v.type, v.sequence);
    db.prepare(
      "DELETE FROM vehicles_present WHERE junction_id=? AND vehicle_id NOT IN (SELECT key FROM json_each(?))",
    ).run(s.config.id, JSON.stringify(s.vehicles));
    if (command)
      db.prepare(
        "INSERT OR IGNORE INTO commands(command_id,junction_id,created_at,payload,status) VALUES(?,?,?,?,?)",
      ).run(
        command.commandId,
        s.config.id,
        Date.now(),
        JSON.stringify(command.payload),
        "ACCEPTED",
      );
    return true;
  });
  const persisted = tx();
  if (persisted) s.audit.splice(0, auditEntries.length);
  return persisted;
}
export function loadAll(): State[] {
  return db
    .prepare("SELECT snapshot FROM junction_state")
    .all()
    .map((r: any) => {
      const o = JSON.parse(r.snapshot);
      o.seen = new Set(o.seen ?? []);
      if (Array.isArray(o.tombstones))
        o.tombstones = Object.fromEntries(
          o.tombstones.map((id: string) => [id, 0]),
        );
      o.tombstones = o.tombstones ?? {};
      o.lastSequence = o.lastSequence ?? {};
      o.emergencyQueue = o.emergencyQueue ?? [];
      o.activeEmergency = o.activeEmergency ?? null;
      o.pendingSentAt = null;
      o.greenSince = o.greenSince ?? 0;
      for (const [id, v] of Object.entries(o.vehicles ?? {})) {
        if (typeof v === "string")
          o.vehicles[id] = {
            direction: v,
            type: "EMPLOYEE_VEHICLE",
            sequence: 0,
            arrivedAt: 0,
          };
      }
      for (const d of ["NORTH", "SOUTH", "EAST", "WEST"])
        o.queues[d] = Object.values(o.vehicles).filter(
          (v: any) => v.direction === d,
        ).length;
      o.audit = [];
      return o as State;
    });
}
export function initSeed() {
  if (!db.prepare("SELECT 1 FROM junction_state LIMIT 1").get()) {
    const cfg: Config = {
      id: "junction-a",
      name: "Junction A",
      yellow_ms: 5000,
      all_red_ms: 2000,
      min_green_ms: 10000,
      max_green_ms: 60000,
      manual_override_ttl_ms: 30000,
    };
    save(createState(cfg));
  }
}

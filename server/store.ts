// node:sqlite state, owner-only (dir 0700, files 0600), plus an append-only JSONL audit log.
import { chmodSync, mkdirSync, appendFileSync, existsSync, openSync, closeSync, statSync, renameSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";

type Sqlite = typeof import("node:sqlite");
function sqlite(): Sqlite {
  const get = (process as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule;
  const mod = get ? (get("node:sqlite") as Sqlite | undefined) : undefined;
  if (!mod) throw new Error("node:sqlite unavailable");
  return mod;
}

export function ensureDir(dir: string) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS expectations (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, owner TEXT NOT NULL, root TEXT NOT NULL, cwd TEXT, provider TEXT,
  mode TEXT, mode_now TEXT, cfg_json TEXT, cfg_refusal TEXT,
  check_json TEXT NOT NULL, fail_json TEXT, state_json TEXT NOT NULL DEFAULT '{}',
  deadline_ms INTEGER NOT NULL, retry_window_ms INTEGER NOT NULL, retries INTEGER NOT NULL, wakes INTEGER NOT NULL DEFAULT 0,
  brief TEXT, pointers TEXT, on_met TEXT NOT NULL, notify_owner INTEGER NOT NULL,
  status TEXT NOT NULL, observed TEXT, created_ms INTEGER NOT NULL, updated_ms INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS exp_status ON expectations(status);
CREATE INDEX IF NOT EXISTS exp_owner ON expectations(owner, name);
CREATE TABLE IF NOT EXISTS budgets (root TEXT NOT NULL, name TEXT NOT NULL, wakes INTEGER NOT NULL, updated_ms INTEGER NOT NULL, PRIMARY KEY (root, name));
CREATE TABLE IF NOT EXISTS lineage (agent TEXT PRIMARY KEY, root TEXT NOT NULL, created_ms INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS actions (
  id INTEGER PRIMARY KEY AUTOINCREMENT, dedupe TEXT UNIQUE, kind TEXT NOT NULL, cls TEXT NOT NULL, prio INTEGER NOT NULL,
  agent TEXT, source TEXT, ref TEXT, level INTEGER NOT NULL DEFAULT 1, text TEXT NOT NULL, status TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0, created_ms INTEGER NOT NULL, next_ms INTEGER NOT NULL, updated_ms INTEGER NOT NULL, reason TEXT,
  try_ms INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS act_status ON actions(status, next_ms);
CREATE TABLE IF NOT EXISTS perms (
  agent TEXT NOT NULL, perm TEXT NOT NULL, name TEXT, kind TEXT, title TEXT,
  first_ms INTEGER NOT NULL, seen_ms INTEGER NOT NULL, level INTEGER NOT NULL DEFAULT 0, notified_ms INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (agent, perm));
CREATE TABLE IF NOT EXISTS agents (
  agent TEXT PRIMARY KEY, status TEXT, error_key TEXT, turn_before_ms INTEGER NOT NULL DEFAULT 0,
  failed_turn TEXT, failed_ms INTEGER NOT NULL DEFAULT 0, failed_start_ms INTEGER NOT NULL DEFAULT 0, failed_msg TEXT,
  turnfail_wake_ms INTEGER NOT NULL DEFAULT 0, woke_ms INTEGER NOT NULL DEFAULT 0,
  alive_boot TEXT, closed_boot TEXT, closed_ms INTEGER NOT NULL DEFAULT 0, archived_ms INTEGER NOT NULL DEFAULT 0,
  notfound_ms INTEGER NOT NULL DEFAULT 0,
  bg_json TEXT, bg_boot TEXT, updated_ms INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS rate (ts_ms INTEGER NOT NULL, kind TEXT NOT NULL, agent TEXT);
CREATE INDEX IF NOT EXISTS rate_ts ON rate(ts_ms);
CREATE TABLE IF NOT EXISTS timed (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, caller TEXT NOT NULL, target TEXT NOT NULL, at_ms INTEGER NOT NULL,
  expires_ms INTEGER NOT NULL, behavior TEXT NOT NULL, prompt TEXT NOT NULL, prompt_sha TEXT NOT NULL,
  status TEXT NOT NULL, reason TEXT, fired_ms INTEGER NOT NULL DEFAULT 0, created_ms INTEGER NOT NULL, updated_ms INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS timed_due ON timed(status, at_ms);
CREATE INDEX IF NOT EXISTS timed_caller ON timed(caller, name);
`;

export function openDb(dir: string, name = "state-v2.sqlite"): DatabaseSync {
  ensureDir(dir);
  const path = join(dir, name);
  const db = new (sqlite().DatabaseSync)(path);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA synchronous = NORMAL");
  db.exec("PRAGMA busy_timeout = 2000");
  db.exec(SCHEMA);
  // try_ms: when the first failed send of a wake began (a send can fail after the message landed)
  const cols = new Set((db.prepare("PRAGMA table_info(actions)").all() as Array<{ name: string }>).map((x) => x.name));
  if (!cols.has("try_ms")) db.exec("ALTER TABLE actions ADD COLUMN try_ms INTEGER NOT NULL DEFAULT 0");
  for (const s of ["", "-wal", "-shm"]) { try { chmodSync(path + s, 0o600); } catch { /* not yet created */ } }
  return db;
}

/** One decision = one transaction. fn must be synchronous. */
export function tx<T>(db: DatabaseSync, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try { const r = fn(); db.exec("COMMIT"); return r; } catch (e) { try { db.exec("ROLLBACK"); } catch { /* ignore */ } throw e; }
}

export function getMeta(db: DatabaseSync, k: string): string | null {
  const r = db.prepare("SELECT v FROM meta WHERE k = ?").get(k) as { v: string } | undefined;
  return r ? r.v : null;
}
export function setMeta(db: DatabaseSync, k: string, v: string) {
  db.prepare("INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").run(k, v);
}

/** Append-only audit log (JSONL, 0600), rotated at 5 MB keeping 3 files. Ids, decisions and reasons only;
 *  never permission inputs, file bodies or message text beyond short excerpts. */
export class AuditLog {
  path: string; max: number; keep: number;
  constructor(dir: string, file = "audit.jsonl", max = 5 * 1024 * 1024, keep = 3) { this.path = join(dir, file); this.max = max; this.keep = keep; }
  line(entry: Record<string, unknown>) {
    try {
      if (existsSync(this.path) && statSync(this.path).size >= this.max) this.rotate();
      if (!existsSync(this.path)) closeSync(openSync(this.path, "a", 0o600));
      appendFileSync(this.path, JSON.stringify({ ts: new Date().toISOString(), ...entry }).slice(0, 4000) + "\n", { mode: 0o600 });
    } catch { /* the audit log never breaks the watchdog */ }
  }
  private rotate() {
    for (let i = this.keep - 1; i >= 1; i--) { const from = i === 1 ? this.path : `${this.path}.${i - 1}`; if (existsSync(from)) renameSync(from, `${this.path}.${i}`); }
  }
}

// Sentinel core: expectations, the watchdog over all agents, and a durable outbox of wakes and owner notices.
// Everything decided here is a row in SQLite first (one transaction per decision) and an effect second, so a daemon
// restart loses nothing. Hard rules:
//   - never answers a permission, never runs a shell, never reads files on the main thread (reader.ts);
//   - never restarts an agent the owner archived or closed; respawn is off by default and needs a confirmed "gone";
//     the one exception (W6/W6b, off by default) is a steward lead closed by a reboot or daemon restart that the runner
//     log shows was requested;
//   - the wake budget belongs to (root agent lineage, expectation name) and re-arming never resets it;
//   - reopens and respawns are capped box-wide and held back under memory pressure and after a daemon restart;
//   - push channels (ntfy, desk) carry fixed templates only (ids, names, counts); other agents' text stays local,
//     redacted and fenced;
//   - W7 timed wakes are delivered at most once: queued in the same transaction that fires them, a send stamps its
//     start first, and a send that failed after the target started a turn is never repeated. A timed wake's prompt
//     is never audited or pushed (its sha256 is).
import type { DatabaseSync } from "node:sqlite";
import { randomBytes, createHash } from "node:crypto";
import { validateCheck, initState, evaluate, describe, type Check, type CheckState, type AgentStatusName } from "./checks.ts";
import { parseDeadline, parseDuration, clean, oneLine, fence, iso, ago, hash, redact, shortId } from "./text.ts";
import { DEFAULTS, type Settings } from "./settings.ts";
import { tx, getMeta, setMeta, type AuditLog } from "./store.ts";
import type { Reader } from "./reader.ts";
import { stewardTick, ensureStewardSchema, req8 } from "./steward.ts";

export interface PermLike { id: string; name?: string; kind?: string; title?: string }
export interface AgentSnap {
  id: string; status: string; title?: string | null; provider?: string; model?: string | null; cwd?: string;
  currentModeId?: string | null; labels?: Record<string, string>; pendingPermissions?: PermLike[];
  lastError?: string; archivedAt?: string | null; backgroundWork?: { count: number }; background?: boolean; internal?: boolean;
}
export type AgentLookup = { kind: "found"; agent: AgentSnap } | { kind: "notFound" } | { kind: "error"; error: string };
export interface BgItem { id: string; kind: string; description: string | null; command?: string; startedAt: string }
/** What a respawn copies from the owner. Captured from the owner's stored record at arm time. */
export interface RespawnCfg {
  toolPolicy: unknown; systemPrompt: string | null; mcpServers: Record<string, unknown> | null;
  providerOptions: Record<string, unknown> | null; labels: Record<string, string>; background: boolean;
}
export interface CreateOpts {
  provider: string; modeId: string; cwd: string; title: string; prompt: string; labels: Record<string, string>;
  idempotencyKey: string; cfg: RespawnCfg;
}
/** The slice of the Paseo API Sentinel uses; index.server.ts adapts PaseoApi to it, tests fake it. */
export interface Api {
  listAgents(): Promise<AgentSnap[]>;
  getAgent(id: string): Promise<AgentLookup>;
  send(id: string, text: string): Promise<void>;
  create(o: CreateOpts): Promise<string>;
  appendTimeline(id: string, data: { text: string; level: number }): Promise<void>;
  listBackground(id: string): Promise<BgItem[]>;
}
export type NoticeClass = "approval" | "owner" | "info";
export interface Notice { title: string; body: string; push: string; level: number; agent: string | null; cls: NoticeClass }
/** Out-of-band owner channel (ntfy). Gets only Notice.push. Returns false when not configured. */
export type Pusher = (n: { title: string; push: string; level: number }) => Promise<boolean>;

export interface Owner { id: string; cwd: string; provider: string; mode: string | null; cfg: RespawnCfg | null; cfgRefusal: string | null }
export interface ExpectInput {
  name: string; check: unknown; fail_check?: unknown; deadline: string;
  on_miss?: { brief?: string; pointers?: string[]; retries?: number; retry_window?: string; notify_owner?: boolean };
  on_met?: "wake" | "none";
}
export type ExpRow = {
  id: string; name: string; owner: string; root: string; cwd: string | null; provider: string | null; mode: string | null; mode_now: string | null;
  cfg_json: string | null; cfg_refusal: string | null;
  check_json: string; fail_json: string | null; state_json: string; deadline_ms: number; retry_window_ms: number; retries: number; wakes: number;
  brief: string | null; pointers: string | null; on_met: string; notify_owner: number; status: string; observed: string | null; created_ms: number; updated_ms: number;
};
/** W7: a one-shot wake of a named agent at a time, with a prompt. */
export interface WakeAtInput { name: string; at: string; prompt: string; agent?: string; behavior?: "queue" | "steer"; expires_after?: string }
export type TimedRow = {
  id: string; name: string; caller: string; target: string; at_ms: number; expires_ms: number; behavior: string; prompt: string; prompt_sha: string;
  status: string; reason: string | null; fired_ms: number; created_ms: number; updated_ms: number;
};
type ActRow = { id: number; dedupe: string; kind: string; cls: string; prio: number; agent: string | null; source: string | null; ref: string | null; level: number; text: string; status: string; attempts: number; created_ms: number; next_ms: number; reason: string | null; try_ms: number };
type AgentRow = {
  agent: string; status: string | null; error_key: string | null; turn_before_ms: number; closed_ms: number; failed_turn: string | null; failed_ms: number; failed_start_ms: number; failed_msg: string | null;
  turnfail_wake_ms: number; woke_ms: number; alive_boot: string | null; closed_boot: string | null; archived_ms: number; notfound_ms: number;
  bg_json: string | null; bg_boot: string | null; updated_ms: number;
};

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,63}$/;
const AGENT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
export const BRIEF_MAX = 4000;
const MAX_DEADLINE_MS = 14 * 86_400_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
const READ_BYTES_PER_TICK = 8 * 1024 * 1024;
/** W7: a timed wake's prompt, in UTF-8 bytes. */
export const TIMED_PROMPT_MAX = 8192;
const TIMED_PER_CALLER = 20;
const TIMED_TOTAL = 200;
const GONE_CONFIRM_MS = 2 * 60_000;
const FAILED_TURN_BACKOFF_MS = 6 * HOUR;
/** Respawns run only in these modes; anything else (bypassPermissions, acceptEdits, auto, full-access) is refused. */
export const SAFE_MODES = ["plan", "default"] as const;

/** The lesser of the arm-time and the current mode, or null when neither is a safe mode. */
export function respawnMode(armMode: string | null, nowMode: string | null): "plan" | "default" | null {
  const modes = [armMode, nowMode].filter((m): m is string => !!m);
  if (!modes.length) return null;
  if (modes.includes("plan")) return "plan";
  if (modes.includes("default")) return "default";
  return null;
}

export class Sentinel {
  db: DatabaseSync; audit: AuditLog; spool: AuditLog; sharedDir: string; boot: string; bootMs: number;
  /** The kernel boot (boot_id, btime ms), for W6; null when /proc could not be read. */
  kernel: { id: string; ms: number } | null;
  reader: Reader; push: Pusher; log: (m: string) => void; memRatio: () => number | null;
  readCfg: ((agent: string) => Promise<{ cfg: RespawnCfg | null; refusal: string | null }>) | null;
  settings: Settings = DEFAULTS;
  lastTick: { ms: number; summary: Record<string, unknown> } | null = null;

  constructor(o: { db: DatabaseSync; audit: AuditLog; spool: AuditLog; sharedDir: string; boot: string; reader: Reader; push?: Pusher; log?: (m: string) => void; startMs?: number; memRatio?: () => number | null; readCfg?: (agent: string) => Promise<{ cfg: RespawnCfg | null; refusal: string | null }>; kernel?: { id: string; ms: number } | null }) {
    this.kernel = o.kernel ?? null;
    this.db = o.db; this.audit = o.audit; this.spool = o.spool; this.sharedDir = o.sharedDir; this.boot = o.boot; this.reader = o.reader;
    this.push = o.push ?? (async () => false); this.log = o.log ?? (() => undefined); this.memRatio = o.memRatio ?? (() => null); this.readCfg = o.readCfg ?? null;
    const start = o.startMs ?? Date.now();
    if (getMeta(this.db, "boot") !== this.boot) { setMeta(this.db, "boot", this.boot); setMeta(this.db, "boot_ms", String(start)); this.audit.line({ event: "boot", boot: this.boot }); }
    this.bootMs = Number(getMeta(this.db, "boot_ms") ?? start);
    ensureStewardSchema(this.db);
    // A respawn that was in flight when the plugin died is retried (the idempotency key makes it the same agent).
    this.db.prepare("UPDATE actions SET status = 'pending' WHERE status = 'creating'").run();
  }

  roots(): string[] { return [...this.settings.allowedRoots, this.sharedDir]; }
  rootOf(agent: string): string { return (this.db.prepare("SELECT root FROM lineage WHERE agent = ?").get(agent) as { root: string } | undefined)?.root ?? agent; }

  // ---------------------------------------------------------------- expectations (agent tools)

  async expect(owner: Owner, input: ExpectInput, now = Date.now()): Promise<{ ok: true; id: string; deadline: string; replaced: boolean; retries: number } | { ok: false; reason: string }> {
    const s = this.settings;
    if (!AGENT_ID_RE.test(owner.id)) return { ok: false, reason: "bad owner" };
    if (typeof input.name !== "string" || !NAME_RE.test(input.name)) return { ok: false, reason: "name: 1..64 chars, letters, digits and . _ : / -, starting with a letter or digit" };
    const c = validateCheck(input.check, this.roots());
    if (!c.ok) return { ok: false, reason: `check: ${c.reason}` };
    let fail: Check | null = null;
    if (input.fail_check !== undefined && input.fail_check !== null) {
      const f = validateCheck(input.fail_check, this.roots());
      if (!f.ok) return { ok: false, reason: `fail_check: ${f.reason}` };
      fail = f.check;
    }
    const deadline = typeof input.deadline === "string" ? parseDeadline(input.deadline, now) : null;
    if (deadline === null) return { ok: false, reason: 'deadline: an ISO time ("2026-12-09T07:00:00+05:30") or a duration ("90m", "2h", "1d")' };
    if (deadline <= now + 30_000) return { ok: false, reason: "deadline must be at least 30 s in the future" };
    if (deadline - now > MAX_DEADLINE_MS) return { ok: false, reason: "deadline at most 14 days ahead" };
    const om = input.on_miss ?? {};
    const asked = om.retries === undefined ? s.defaultRetries : om.retries;
    if (!Number.isInteger(asked) || asked < 0 || asked > s.maxRetries) return { ok: false, reason: `on_miss.retries: 0..${s.maxRetries}` };
    const rw = om.retry_window === undefined ? s.retryWindowMinutes * 60_000 : parseDuration(om.retry_window);
    if (rw === null || rw < 60_000 || rw > DAY) return { ok: false, reason: 'on_miss.retry_window: a duration from "1m" to "24h"' };
    const brief = om.brief === undefined ? null : clean(om.brief, BRIEF_MAX + 1);
    if (brief !== null && brief.length > BRIEF_MAX) return { ok: false, reason: `on_miss.brief: at most ${BRIEF_MAX} characters` };
    const pointers = Array.isArray(om.pointers) ? om.pointers : [];
    if (pointers.length > 10 || !pointers.every((p) => typeof p === "string" && p.length > 0 && p.length <= 300)) return { ok: false, reason: "on_miss.pointers: up to 10 strings of at most 300 characters (paths, commit ids, spec sections)" };
    const onMet = input.on_met ?? "wake";
    if (onMet !== "wake" && onMet !== "none") return { ok: false, reason: 'on_met: "wake" or "none"' };

    // The wake budget belongs to the lineage and the name; re-arming never resets it.
    const root = this.rootOf(owner.id);
    const b = this.db.prepare("SELECT wakes, updated_ms FROM budgets WHERE root = ? AND name = ?").get(root, input.name) as { wakes: number; updated_ms: number } | undefined;
    const used = b && now - b.updated_ms < 7 * DAY ? b.wakes : 0;
    const left = s.maxRetries - used;
    if (left <= 0) return { ok: false, reason: `the wake budget for "${input.name}" in this agent lineage is used up (${used} wakes); the owner was told. It resets when the check is met, or after 7 days.` };
    const retries = Math.min(asked, left);
    const okState = await initState(c.check, this.roots(), this.reader);
    const failState = fail ? await initState(fail, this.roots(), this.reader) : {};

    return tx(this.db, () => {
      const existing = this.db.prepare("SELECT id FROM expectations WHERE owner = ? AND name = ? AND status = 'armed'").get(owner.id, input.name) as { id: string } | undefined;
      if (!existing) {
        const n = (this.db.prepare("SELECT COUNT(*) AS n FROM expectations WHERE owner = ? AND status = 'armed'").get(owner.id) as { n: number }).n;
        if (n >= s.maxExpectationsPerAgent) return { ok: false as const, reason: `you have ${n} armed expectations (max ${s.maxExpectationsPerAgent}); close some with expect_done` };
        const total = (this.db.prepare("SELECT COUNT(*) AS n FROM expectations WHERE status = 'armed'").get() as { n: number }).n;
        if (total >= s.maxArmedTotal) return { ok: false as const, reason: `Sentinel holds ${total} armed expectations box-wide (max ${s.maxArmedTotal}); try later` };
      } else {
        this.db.prepare("UPDATE expectations SET status = 'replaced', updated_ms = ? WHERE id = ?").run(now, existing.id);
      }
      const id = "exp_" + randomBytes(6).toString("hex");
      this.db.prepare(`INSERT INTO expectations (id, name, owner, root, cwd, provider, mode, mode_now, cfg_json, cfg_refusal, check_json, fail_json, state_json,
        deadline_ms, retry_window_ms, retries, wakes, brief, pointers, on_met, notify_owner, status, observed, created_ms, updated_ms)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, 'armed', NULL, ?, ?)`).run(
        id, input.name, owner.id, root, owner.cwd, owner.provider, owner.mode, owner.mode,
        owner.cfg ? JSON.stringify(owner.cfg) : null, owner.cfg ? null : (owner.cfgRefusal ?? "owner record not read"),
        JSON.stringify(c.check), fail ? JSON.stringify(fail) : null, JSON.stringify({ ok: okState, fail: failState }),
        deadline, rw, retries, brief, pointers.length ? JSON.stringify(pointers.map((p) => clean(p, 300))) : null, onMet, om.notify_owner ? 1 : 0, now, now);
      this.audit.line({ event: "expect.armed", id, owner: owner.id, root, name: input.name, check: c.check.type, deadline: iso(deadline), retries, replaced: existing?.id ?? null });
      return { ok: true as const, id, deadline: iso(deadline), replaced: !!existing, retries };
    });
  }

  expectDone(ownerId: string, name: string, outcome = "done", now = Date.now()): { ok: boolean; reason?: string; closed: number } {
    const st = outcome === "cancelled" ? "cancelled" : "done";
    return tx(this.db, () => {
      const ids = this.db.prepare("SELECT id FROM expectations WHERE owner = ? AND name = ? AND status = 'armed'").all(ownerId, name) as { id: string }[];
      for (const { id } of ids) {
        this.db.prepare("UPDATE expectations SET status = ?, updated_ms = ? WHERE id = ?").run(st, now, id);
        this.db.prepare("UPDATE actions SET status = 'dropped', reason = 'expect_done', updated_ms = ? WHERE ref = ? AND status = 'pending'").run(now, id);
      }
      this.audit.line({ event: "expect.done", owner: ownerId, name, outcome: st, closed: ids.length });
      return ids.length ? { ok: true, closed: ids.length } : { ok: false, reason: "no armed expectation with that name is yours", closed: 0 };
    });
  }

  expectList(ownerId: string, now = Date.now()): ExpRow[] {
    return this.db.prepare("SELECT * FROM expectations WHERE owner = ? AND (status = 'armed' OR updated_ms > ?) ORDER BY created_ms DESC LIMIT 40").all(ownerId, now - DAY) as ExpRow[];
  }

  // ---------------------------------------------------------------- W7: timed wakes (agent tools)

  /** Arm a one-shot wake of `agent` (default: the caller) at `at` with `prompt`. A caller may target another agent
   *  only when Sentinel can see it and it is not archived (nor opted out); `lookup` is the daemon's agent lookup. */
  async wakeAt(caller: string, input: WakeAtInput, lookup: ((id: string) => Promise<AgentLookup>) | null, now = Date.now()):
    Promise<{ ok: true; id: string; target: string; at: string; expires: string; behavior: string; replaced: boolean } | { ok: false; reason: string }> {
    const s = this.settings;
    if (!AGENT_ID_RE.test(caller)) return { ok: false, reason: "bad caller" };
    if (typeof input.name !== "string" || !NAME_RE.test(input.name)) return { ok: false, reason: "name: 1..64 chars, letters, digits and . _ : / -, starting with a letter or digit" };
    const target = input.agent === undefined || input.agent === null || input.agent === "" ? caller : input.agent;
    if (typeof target !== "string" || !AGENT_ID_RE.test(target)) return { ok: false, reason: "agent: an agent id (letters, digits, _ and -), or leave it out to wake yourself" };
    const at = typeof input.at === "string" ? parseDeadline(input.at.trim(), now) : null;
    if (at === null) return { ok: false, reason: 'at: an ISO time ("2026-12-09T07:00:00+05:30") or a duration from now ("90m", "2h", "1d")' };
    if (at <= now + 30_000) return { ok: false, reason: "at must be at least 30 s in the future" };
    if (at - now > MAX_DEADLINE_MS) return { ok: false, reason: "at most 14 days ahead" };
    const behavior = input.behavior ?? "queue";
    if (behavior !== "queue" && behavior !== "steer") return { ok: false, reason: 'behavior: "queue" (wait until the agent is idle, the default) or "steer" (send even while it runs)' };
    const window = input.expires_after === undefined || input.expires_after === null ? s.timedWakeGraceMinutes * 60_000 : typeof input.expires_after === "string" ? parseDuration(input.expires_after) : null;
    if (window === null || window < 60_000 || window > DAY) return { ok: false, reason: 'expires_after: a duration from "1m" to "24h"' };
    if (typeof input.prompt !== "string") return { ok: false, reason: "prompt: text" };
    const bytes = Buffer.byteLength(input.prompt, "utf8");
    if (bytes > TIMED_PROMPT_MAX) return { ok: false, reason: `prompt: at most ${TIMED_PROMPT_MAX} bytes (UTF-8); this one has ${bytes}` };
    const prompt = clean(input.prompt, TIMED_PROMPT_MAX);
    if (!prompt.trim()) return { ok: false, reason: "prompt: empty" };

    if (target !== caller) {
      const local = this.db.prepare("SELECT archived_ms FROM agents WHERE agent = ?").get(target) as { archived_ms: number } | undefined;
      if (local && local.archived_ms > 0) return { ok: false, reason: `agent ${target} is archived; Sentinel never wakes an archived agent` };
      if (!lookup) return { ok: false, reason: "Sentinel cannot look up the target agent right now; try again in a minute" };
      const look = await lookup(target);
      if (look.kind === "error") return { ok: false, reason: "could not look up the target agent; try again" };
      if (look.kind === "notFound") return { ok: false, reason: `no agent ${target}` };
      if (look.agent.archivedAt) { this.onArchive(target, now); return { ok: false, reason: `agent ${target} is archived; Sentinel never wakes an archived agent` }; }
      if (this.optedOut(look.agent)) return { ok: false, reason: `agent ${target} is labelled ${s.optOutLabel}=off; other agents may not wake it` };
    }
    const sha = createHash("sha256").update(prompt).digest("hex").slice(0, 16);

    return tx(this.db, () => {
      const busy = this.db.prepare("SELECT id FROM timed WHERE caller = ? AND name = ? AND status = 'queued'").get(caller, input.name) as { id: string } | undefined;
      if (busy) return { ok: false as const, reason: `timed wake "${input.name}" is being delivered now; use another name, or cancel it with expect_done` };
      const existing = this.db.prepare("SELECT id FROM timed WHERE caller = ? AND name = ? AND status = 'armed'").get(caller, input.name) as { id: string } | undefined;
      if (!existing) {
        const n = (this.db.prepare("SELECT COUNT(*) AS n FROM timed WHERE caller = ? AND status IN ('armed','queued')").get(caller) as { n: number }).n;
        if (n >= TIMED_PER_CALLER) return { ok: false as const, reason: `you have ${n} timed wakes (max ${TIMED_PER_CALLER}); cancel some with expect_done` };
        const total = (this.db.prepare("SELECT COUNT(*) AS n FROM timed WHERE status IN ('armed','queued')").get() as { n: number }).n;
        if (total >= TIMED_TOTAL) return { ok: false as const, reason: `Sentinel holds ${total} timed wakes box-wide (max ${TIMED_TOTAL}); try later` };
      } else {
        this.db.prepare("UPDATE timed SET status = 'replaced', prompt = '', updated_ms = ? WHERE id = ?").run(now, existing.id);
      }
      const id = "tw_" + randomBytes(6).toString("hex");
      this.db.prepare(`INSERT INTO timed (id, name, caller, target, at_ms, expires_ms, behavior, prompt, prompt_sha, status, reason, fired_ms, created_ms, updated_ms)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'armed', NULL, 0, ?, ?)`).run(id, input.name, caller, target, at, at + window, behavior, prompt, sha, now, now);
      this.audit.line({ event: "timed.armed", id, caller, target, name: input.name, at: iso(at), expires: iso(at + window), behavior, prompt_sha256: sha, prompt_bytes: bytes, replaced: existing?.id ?? null });
      return { ok: true as const, id, target, at: iso(at), expires: iso(at + window), behavior, replaced: !!existing };
    });
  }

  /** Cancel the caller's timed wake by name (armed, or fired and not yet delivered). */
  timedCancel(caller: string, name: string, now = Date.now()): number {
    return tx(this.db, () => {
      const rows = this.db.prepare("SELECT id, target, prompt_sha FROM timed WHERE caller = ? AND name = ? AND status IN ('armed','queued')").all(caller, name) as Array<{ id: string; target: string; prompt_sha: string }>;
      for (const r of rows) {
        this.db.prepare("UPDATE timed SET status = 'cancelled', reason = 'expect_done', prompt = '', updated_ms = ? WHERE id = ?").run(now, r.id);
        this.db.prepare("UPDATE actions SET status = 'dropped', reason = 'cancelled', text = '', updated_ms = ? WHERE kind = 'wake' AND cls = 'timed' AND ref = ? AND status = 'pending'").run(now, r.id);
        this.audit.line({ event: "timed.cancelled", id: r.id, caller, target: r.target, name, prompt_sha256: r.prompt_sha });
      }
      return rows.length;
    });
  }

  /** The caller's timed wakes: pending ones and those that ended in the last 24 h (the prompt is not listed). */
  timedList(caller: string, now = Date.now()): TimedRow[] {
    return this.db.prepare("SELECT * FROM timed WHERE caller = ? AND (status IN ('armed','queued') OR updated_ms > ?) ORDER BY at_ms ASC LIMIT 40").all(caller, now - DAY) as TimedRow[];
  }

  // ---------------------------------------------------------------- hook events (cheap SQLite writes only)

  private agentRow(id: string, now: number): AgentRow {
    this.db.prepare("INSERT INTO agents (agent, updated_ms) VALUES (?, ?) ON CONFLICT(agent) DO NOTHING").run(id, now);
    return this.db.prepare("SELECT * FROM agents WHERE agent = ?").get(id) as AgentRow;
  }
  onTurnBefore(agent: string, now = Date.now()) { this.agentRow(agent, now); this.db.prepare("UPDATE agents SET turn_before_ms = ?, alive_boot = ?, updated_ms = ? WHERE agent = ?").run(now, this.boot, now, agent); }
  onTurnAfter(agent: string, turnId: string | null, outcome: { kind: string; error?: { message?: string } }, now = Date.now()) {
    if (outcome.kind !== "failed") return;
    const row = this.agentRow(agent, now);
    this.db.prepare("UPDATE agents SET failed_turn = ?, failed_ms = ?, failed_start_ms = ?, failed_msg = ?, updated_ms = ? WHERE agent = ?").run(turnId ?? `t${now}`, now, row.turn_before_ms, clean(outcome.error?.message ?? "", 500), now, agent);
    this.audit.line({ event: "turn.failed", agent, turnId });
  }
  onPermission(agent: string, p: PermLike, now = Date.now()) {
    this.db.prepare(`INSERT INTO perms (agent, perm, name, kind, title, first_ms, seen_ms) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(agent, perm) DO UPDATE SET seen_ms = excluded.seen_ms`).run(agent, String(p.id).slice(0, 200), oneLine(p.name ?? "", 40), oneLine(p.kind ?? "", 20), oneLine(p.title ?? "", 80), now, now);
  }
  onPermissionResolved(agent: string, permId: string) { this.db.prepare("DELETE FROM perms WHERE agent = ? AND perm = ?").run(agent, permId); }
  /** Every observed close is the owner's: Sentinel never reopens a closed agent. */
  onClose(agent: string, now = Date.now()) {
    this.agentRow(agent, now);
    this.db.prepare("UPDATE agents SET closed_boot = ?, closed_ms = ?, alive_boot = NULL, updated_ms = ? WHERE agent = ?").run(this.boot, now, now, agent);
    this.audit.line({ event: "agent.closed", agent });
  }
  onArchive(agent: string, now = Date.now()) { this.agentRow(agent, now); this.db.prepare("UPDATE agents SET archived_ms = ?, updated_ms = ? WHERE agent = ?").run(now, now, agent); this.audit.line({ event: "agent.archived", agent }); }

  // ---------------------------------------------------------------- outbox

  /** W5: follow up steward registries (re-arm after a restart first). Wakes and notices go through the outbox. */
  async steward(byId: Map<string, AgentSnap> | null, now: number) {
    const s = this.settings;
    return stewardTick({
      db: this.db, reader: this.reader, roots: this.roots(), bootMs: this.bootMs, boot: this.boot, kernel: this.kernel, statusOf: this.statusOf(byId),
      closedMs: (agent) => (this.db.prepare("SELECT closed_ms FROM agents WHERE agent = ?").get(agent) as { closed_ms: number } | undefined)?.closed_ms ?? 0,
      enqueueWake: (dedupe, agent, text, cls, prio, ref) => this.enqueue({ dedupe, kind: "wake", cls, prio, agent, text, ref: ref ?? null }, now),
      notifyOwner: (dedupe, agent, level, title, push, body) => this.notify(dedupe, agent, "owner", level, title, push, body, now),
      audit: (e) => this.audit.line(e),
      settings: { registries: s.stewardRegistries, resume: s.stewardResumeCommand, rebootResume: s.stewardResumeAfterTriggeredReboot, rowMin: s.stewardRowMinutes, ownerMin: s.stewardOwnerMinutes,
        verifyMin: s.stewardVerifyMinutes, watchdogMin: s.stewardWatchdogMinutes, recurrenceHours: s.stewardRecurrenceHours },
    }, now);
  }

  private enqueue(a: { dedupe: string; kind: "wake" | "notify"; cls: string; prio: number; agent: string | null; source?: string | null; ref?: string | null; level?: number; text: string }, now: number): boolean {
    const r = this.db.prepare(`INSERT INTO actions (dedupe, kind, cls, prio, agent, source, ref, level, text, status, attempts, created_ms, next_ms, updated_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?) ON CONFLICT(dedupe) DO NOTHING`).run(a.dedupe, a.kind, a.cls, a.prio, a.agent, a.source ?? a.agent, a.ref ?? null, a.level ?? 1, a.text, now, now, now);
    if (Number(r.changes)) this.audit.line({ event: "action.queued", kind: a.kind, cls: a.cls, agent: a.agent, ref: a.ref ?? null, dedupe: a.dedupe, level: a.level ?? 1 });
    return Number(r.changes) > 0;
  }
  /** title/push: fixed templates (ids, names, counts). body: local channels only; redacted, other agents' text fenced. */
  private notify(dedupe: string, agent: string | null, cls: NoticeClass, level: number, title: string, push: string, body: string, now: number) {
    return this.enqueue({ dedupe, kind: "notify", cls, prio: cls === "approval" ? 0 : cls === "owner" ? 1 : 2, agent, level, text: JSON.stringify({ title, push, body: redact(body) }) }, now);
  }
  private rateCount(kind: string, agent: string | null, now: number, window = HOUR): number {
    if (agent) return (this.db.prepare("SELECT COUNT(*) AS n FROM rate WHERE kind = ? AND agent = ? AND ts_ms > ?").get(kind, agent, now - window) as { n: number }).n;
    return (this.db.prepare("SELECT COUNT(*) AS n FROM rate WHERE kind = ? AND ts_ms > ?").get(kind, now - window) as { n: number }).n;
  }
  private rate(kind: string, agent: string | null, now: number) { this.db.prepare("INSERT INTO rate (ts_ms, kind, agent) VALUES (?, ?, ?)").run(now, kind, agent); }
  private setAct(id: number, status: string, reason: string | null, now: number, next?: number, attempts?: number) {
    this.db.prepare("UPDATE actions SET status = ?, reason = ?, updated_ms = ?, next_ms = COALESCE(?, next_ms), attempts = COALESCE(?, attempts) WHERE id = ?").run(status, reason, now, next ?? null, attempts ?? null, id);
  }

  /** Reopen or respawn allowed now? The W6 resume of a lead after a requested reboot skips the post-restart hold (it is
   *  one agent, once per boot, and the owner's rule is to resume it at once); memory and the hourly cap still apply. */
  reopenGate(now: number, afterRequestedReboot = false): string | null {
    const s = this.settings;
    if (!afterRequestedReboot && now < this.bootMs + s.reopenHoldMinutes * 60_000) return "hold_after_restart";
    const m = this.memRatio();
    if (m !== null && m * 100 >= s.memoryGuardPercent) return `memory_${Math.round(m * 100)}pct`;
    if (this.rateCount("reopen", null, now) >= s.maxReopensPerHour) return "reopen_cap";
    return null;
  }

  // ---------------------------------------------------------------- the tick

  /** One pass: expectations, the watchdog (when the API is ready), then delivery. Never throws. */
  async tick(api: Api | null, now = Date.now()): Promise<Record<string, unknown>> {
    const summary: Record<string, unknown> = { api: !!api };
    if (!this.settings.enabled) { summary.disabled = true; return summary; }
    try {
      this.db.prepare("DELETE FROM rate WHERE ts_ms < ?").run(now - 2 * DAY);
      this.db.prepare("DELETE FROM actions WHERE status NOT IN ('pending','creating') AND updated_ms < ?").run(now - 30 * DAY);
      this.db.prepare("DELETE FROM expectations WHERE status != 'armed' AND updated_ms < ?").run(now - 30 * DAY);
      this.db.prepare("DELETE FROM timed WHERE status NOT IN ('armed','queued') AND updated_ms < ?").run(now - 30 * DAY);
      // A timed wake's prompt is kept only while it may still be sent.
      this.db.prepare("UPDATE timed SET prompt = '' WHERE status NOT IN ('armed','queued') AND prompt != ''").run();
      this.db.prepare("UPDATE actions SET text = '' WHERE cls = 'timed' AND status NOT IN ('pending','creating') AND text != ''").run();
      let agents: AgentSnap[] | null = null;
      if (api) { try { agents = await api.listAgents(); } catch (e) { summary.listError = oneLine((e as Error)?.message, 120); } }
      const byId = agents ? new Map(agents.map((a) => [a.id, a])) : null;
      if (agents) this.restartSummary(agents, now);
      summary.expectations = await this.evaluateExpectations(byId, now);
      summary.timed = this.fireTimed(now);
      if (api && agents) summary.watchdog = await this.watchdog(api, agents, now);
      if (this.settings.stewardRegistries.length) summary.steward = await this.steward(byId, now);
      summary.delivered = await this.deliver(api, now);
      if (this.reader.disabled) {
        summary.fileChecks = "disabled";
        this.notify(`reader-disabled:${this.boot}`, null, "owner", 2, "Sentinel: file checks disabled", "Sentinel: file checks disabled after 3 stuck reads (FUSE/FIFO?); see audit.jsonl",
          "Three file reads did not return within the deadline, so Sentinel stopped all file checks until the plugin restarts. The paths are in audit.jsonl (reader.stuck).", now);
      }
    } catch (e) {
      summary.error = oneLine((e as Error)?.message ?? e, 200);
      this.log(`sentinel: tick failed: ${summary.error}`);
    }
    this.lastTick = { ms: now, summary };
    return summary;
  }

  statusOf(byId: Map<string, AgentSnap> | null) {
    if (!byId) return null;
    return (id: string): AgentStatusName => {
      const a = byId.get(id);
      if (!a) return "gone";
      if (a.archivedAt) return "archived";
      return (["idle", "running", "error", "closed"].includes(a.status) ? a.status : a.status === "initializing" ? "running" : "gone") as AgentStatusName;
    };
  }

  /** Once per boot, when the API is there: expectations whose agents the restart closed are paused; tell the owner. */
  private restartSummary(agents: AgentSnap[], now: number) {
    if (getMeta(this.db, "restart_notice_boot") === this.boot) return;
    setMeta(this.db, "restart_notice_boot", this.boot);
    const closed = new Set(agents.filter((a) => a.status === "closed").map((a) => a.id));
    const rows = this.db.prepare(`SELECT e.owner AS owner, COUNT(*) AS n FROM expectations e JOIN agents g ON g.agent = e.owner
      WHERE e.status = 'armed' AND g.alive_boot IS NOT NULL AND g.alive_boot != ? GROUP BY e.owner`).all(this.boot) as Array<{ owner: string; n: number }>;
    const hit = rows.filter((r) => closed.has(r.owner));
    if (!hit.length) return;
    const n = hit.reduce((a, r) => a + r.n, 0);
    this.notify(`restart:${this.boot}`, null, "owner", 2, "Sentinel: paused by restart",
      `Sentinel: ${n} expectation(s) of ${hit.length} agent(s) paused by the daemon restart; reopen them to resume`,
      `The daemon restarted and these agents are closed: ${hit.map((r) => `${r.owner} (${r.n})`).join(", ")}. Sentinel never reopens agents; reopen the ones that should continue.`, now);
  }

  /** The owner archived an agent: its expectations stop; Sentinel never restarts it. */
  private stopArchived(agent: string, now: number) {
    tx(this.db, () => {
      const rows = this.db.prepare("SELECT id, name FROM expectations WHERE owner = ? AND status = 'armed'").all(agent) as { id: string; name: string }[];
      this.db.prepare("UPDATE expectations SET status = 'cancelled', observed = 'owner agent archived', updated_ms = ? WHERE owner = ? AND status = 'armed'").run(now, agent);
      this.db.prepare("UPDATE actions SET status = 'dropped', reason = 'agent_archived', updated_ms = ? WHERE agent = ? AND kind = 'wake' AND cls != 'timed' AND status = 'pending'").run(now, agent);
      this.audit.line({ event: "expect.cancelled_archived", agent, expectations: rows.map((r) => r.id) });
      if (rows.length) this.notify(`archived:${agent}`, agent, "owner", 1, "Sentinel: expectations stopped",
        `Sentinel: agent ${shortId(agent)} was archived; ${rows.length} expectation(s) stopped, not restarted`,
        `Agent ${agent} was archived, so Sentinel cancelled its ${rows.length} armed expectation(s) (${rows.map((r) => r.name).join(", ")}) and will not restart it.`, now);
    });
  }

  async evaluateExpectations(byId: Map<string, AgentSnap> | null, now: number) {
    const rows = this.db.prepare("SELECT * FROM expectations WHERE status = 'armed' ORDER BY deadline_ms ASC LIMIT 300").all() as ExpRow[];
    const out = { checked: 0, met: 0, missed: 0, exhausted: 0, undecided: 0 };
    const roots = this.roots();
    const agentStatus = this.statusOf(byId);
    const budget = { bytes: READ_BYTES_PER_TICK };
    for (const r of rows) {
      const ag = this.db.prepare("SELECT archived_ms FROM agents WHERE agent = ?").get(r.owner) as { archived_ms: number } | undefined;
      if (ag && ag.archived_ms > 0) { this.stopArchived(r.owner, now); continue; }
      const cur = this.db.prepare("SELECT status FROM expectations WHERE id = ?").get(r.id) as { status: string } | undefined;
      if (cur?.status !== "armed") continue;
      out.checked++;
      let st: { ok: CheckState; fail: CheckState };
      try { st = JSON.parse(r.state_json); } catch { st = { ok: {}, fail: {} }; }
      const check = JSON.parse(r.check_json) as Check;
      const ctx = { roots, createdMs: r.created_ms, agentStatus, reader: this.reader, budget };
      let failHit: string | null = null;
      if (r.fail_json) {
        const f = await evaluate(JSON.parse(r.fail_json) as Check, st.fail ?? {}, ctx);
        st.fail = f.state;
        if (f.met) failHit = f.observed;
      }
      const ev = await evaluate(check, st.ok ?? {}, ctx);
      st.ok = ev.state;
      if (ev.met === null && !failHit) out.undecided++;
      const observed = failHit ? `fail check matched: ${failHit}` : ev.observed;
      const modeNow = byId?.get(r.owner)?.currentModeId ?? r.mode_now;
      tx(this.db, () => {
        this.db.prepare("UPDATE expectations SET state_json = ?, observed = ?, mode_now = ?, updated_ms = ? WHERE id = ?").run(JSON.stringify(st), observed, modeNow, now, r.id);
        if (!failHit && ev.met) {
          out.met++;
          this.db.prepare("UPDATE expectations SET status = 'met', updated_ms = ? WHERE id = ?").run(now, r.id);
          this.db.prepare("DELETE FROM budgets WHERE root = ? AND name = ?").run(r.root, r.name); // success resets the lineage budget
          this.audit.line({ event: "expect.met", id: r.id, owner: r.owner, name: r.name });
          if (r.on_met === "wake") this.enqueue({ dedupe: `exp:${r.id}:met`, kind: "wake", cls: "exp", prio: 1, agent: r.owner, ref: r.id, text: metPrompt(r, observed) }, now);
          return;
        }
        if (!failHit && now < r.deadline_ms) return;
        const why = failHit ? "the fail check matched" : `the deadline ${iso(r.deadline_ms)} passed`;
        if (r.wakes < r.retries) {
          out.missed++;
          const wakes = r.wakes + 1;
          this.db.prepare("UPDATE expectations SET wakes = ?, deadline_ms = ?, updated_ms = ? WHERE id = ?").run(wakes, now + r.retry_window_ms, now, r.id);
          this.db.prepare(`INSERT INTO budgets (root, name, wakes, updated_ms) VALUES (?, ?, 1, ?)
            ON CONFLICT(root, name) DO UPDATE SET wakes = budgets.wakes + 1, updated_ms = excluded.updated_ms`).run(r.root, r.name, now);
          // A fail check that stays true must not burn the whole budget at once.
          if (failHit) this.db.prepare("UPDATE expectations SET fail_json = NULL WHERE id = ?").run(r.id);
          this.audit.line({ event: "expect.missed", id: r.id, owner: r.owner, name: r.name, why: failHit ? "fail_check" : "deadline", wake: wakes, of: r.retries });
          this.enqueue({ dedupe: `exp:${r.id}:miss:${wakes}`, kind: "wake", cls: "exp", prio: 1, agent: r.owner, ref: r.id, text: missPrompt({ ...r, wakes }, why, observed) }, now);
          if (r.notify_owner) this.notify(`exp:${r.id}:owner:${wakes}`, r.owner, "info", 1, `Sentinel: missed ${r.name}`,
            `Sentinel: agent ${shortId(r.owner)} missed "${r.name}"; waking it (${wakes}/${r.retries})`,
            `Agent ${r.owner}: expectation "${r.name}" missed (${why}). Sentinel is waking the agent (${wakes} of ${r.retries}).\n${fence("observed", clean(observed, 300))}`, now);
        } else {
          out.exhausted++;
          this.db.prepare("UPDATE expectations SET status = 'exhausted', updated_ms = ? WHERE id = ?").run(now, r.id);
          this.audit.line({ event: "expect.exhausted", id: r.id, owner: r.owner, name: r.name, why: failHit ? "fail_check" : "deadline", wakes: r.wakes });
          this.gaveUp(r, why, observed, now);
        }
      });
    }
    return out;
  }

  /** "Gave up" always reaches the owner: local channels unconditionally, push in the owner class, coalesced per lineage per hour. */
  private gaveUp(r: ExpRow, why: string, observed: string, now: number) {
    const dedupe = `gaveup:${r.root}:${Math.floor(now / HOUR)}`;
    const existing = this.db.prepare("SELECT id, text FROM actions WHERE dedupe = ? AND status = 'pending'").get(dedupe) as { id: number; text: string } | undefined;
    if (existing) {
      const t = JSON.parse(existing.text) as { names: string[]; title: string; push: string; body: string };
      t.names = [...new Set([...(t.names ?? []), r.name])].slice(0, 20);
      t.push = `Sentinel gave up: ${t.names.length} expectation(s) of agent ${shortId(r.owner)} (${t.names.slice(0, 5).join(", ")})`;
      t.body += `\n\n${redact(`Expectation "${r.name}" of agent ${r.owner}: missed (${why}) after ${r.wakes} wake(s).`)}`;
      this.db.prepare("UPDATE actions SET text = ?, updated_ms = ? WHERE id = ?").run(JSON.stringify(t), now, existing.id);
      return;
    }
    const sent = this.db.prepare("SELECT 1 FROM actions WHERE dedupe = ?").get(dedupe);
    const key = sent ? `${dedupe}:${r.id}` : dedupe;
    this.enqueue({ dedupe: key, kind: "notify", cls: "owner", prio: 1, agent: r.owner, source: r.root, level: 2, text: JSON.stringify({
      names: [r.name], title: "Sentinel: gave up",
      push: `Sentinel gave up: expectation ${r.name} of agent ${shortId(r.owner)}`,
      body: redact(`Expectation "${r.name}" of agent ${r.owner}: missed (${why}) after ${r.wakes} wake(s); Sentinel stops retrying. Check: ${describe(JSON.parse(r.check_json) as Check)}.\n`) + fence("observed", clean(observed, 300)),
    }) }, now);
  }

  optedOut(a: AgentSnap): boolean { return (a.labels ?? {})[this.settings.optOutLabel] === "off"; }

  async watchdog(api: Api, agents: AgentSnap[], now: number) {
    const s = this.settings;
    const out = { agents: 0, perms: 0, permNotices: 0, errorWakes: 0, failedTurnWakes: 0, bgLost: 0 };
    let bgLists = 0;
    for (const a of agents.slice(0, 1000)) {
      if (!AGENT_ID_RE.test(a.id) || a.archivedAt || a.internal) continue;
      if (a.background && !s.watchBackgroundAgents) continue;
      if (this.optedOut(a)) { this.db.prepare("DELETE FROM perms WHERE agent = ?").run(a.id); continue; }
      out.agents++;
      const row = this.agentRow(a.id, now);
      const ended = a.status === "closed" || a.status === "error";
      this.db.prepare("UPDATE agents SET notfound_ms = 0, alive_boot = CASE WHEN ? THEN alive_boot ELSE ? END WHERE agent = ?").run(a.status === "closed" ? 1 : 0, this.boot, a.id);

      // W1. Approvals nobody answers. Sentinel only reminds the owner; it never answers. Push: id and age only.
      const seen = new Set<string>();
      for (const p of (a.pendingPermissions ?? []).slice(0, 20)) { if (p && typeof p.id === "string") { this.onPermission(a.id, p, now); seen.add(p.id.slice(0, 200)); } }
      for (const pr of this.db.prepare("SELECT * FROM perms WHERE agent = ?").all(a.id) as Array<{ perm: string; name: string; kind: string; title: string; first_ms: number; level: number; notified_ms: number }>) {
        if (!seen.has(pr.perm)) { this.db.prepare("DELETE FROM perms WHERE agent = ? AND perm = ?").run(a.id, pr.perm); continue; }
        out.perms++;
        const age = now - pr.first_ms;
        const due = pr.level === 0 ? age >= s.permissionNotifyMinutes * 60_000 : now - pr.notified_ms >= s.permissionRepeatMinutes * 60_000;
        if (!due || pr.level >= s.permissionMaxLevel) continue;
        const level = pr.level + 1;
        this.db.prepare("UPDATE perms SET level = ?, notified_ms = ? WHERE agent = ? AND perm = ?").run(level, now, a.id, pr.perm);
        const mins = Math.round(age / 60_000);
        if (this.notify(`perm:${a.id}:${pr.perm}:${level}`, a.id, "approval", level, level > 1 ? `Sentinel: approval still waiting (${level})` : "Sentinel: approval waiting",
          `Agent ${shortId(a.id)} waits for approval (${mins} min)`,
          `Agent ${a.id} has waited ${ago(age)} for an approval (${pr.kind || "permission"}${pr.name ? `, ${pr.name}` : ""}). Sentinel never answers approvals; open the agent in Paseo to decide.${level >= s.permissionMaxLevel ? " Last reminder." : ""}\n` +
            fence("agent title and request title", `${oneLine(a.title ?? "", 60)} | ${pr.title}`), now)) out.permNotices++;
      }

      // W2. An agent in error: one wake per distinct error (delivery gates it as a reopen).
      if (a.status === "error") {
        const key = hash(a.lastError ?? "");
        if (row.error_key !== key) {
          this.db.prepare("UPDATE agents SET error_key = ? WHERE agent = ?").run(key, a.id);
          if (s.wakeOnError && this.enqueue({ dedupe: `err:${a.id}:${key}:${Math.floor(now / DAY)}`, kind: "wake", cls: "watch", prio: 2, agent: a.id, text: errorPrompt(a.lastError ?? "") }, now)) out.errorWakes++;
        }
      } else if (row.error_key) this.db.prepare("UPDATE agents SET error_key = NULL WHERE agent = ?").run(a.id);

      // W3. A failed turn, then idle: one wake per agent per 6 h; never for a turn Sentinel's own wake started.
      if (row.failed_ms > 0) {
        if (row.turn_before_ms > row.failed_ms) this.db.prepare("UPDATE agents SET failed_ms = 0 WHERE agent = ?").run(a.id);
        else if (a.status !== "running" && a.status !== "initializing" && now - row.failed_ms >= 60_000) {
          this.db.prepare("UPDATE agents SET failed_ms = 0 WHERE agent = ?").run(a.id);
          const ownWake = row.woke_ms > 0 && row.failed_start_ms >= row.woke_ms - 5_000 && row.failed_start_ms <= row.woke_ms + 120_000;
          const backoff = now - row.turnfail_wake_ms < FAILED_TURN_BACKOFF_MS;
          if (ownWake || backoff) this.audit.line({ event: "turnfail.skipped", agent: a.id, why: ownWake ? "sentinel_wake_turn" : "backoff" });
          else if (s.wakeOnFailedTurn && this.enqueue({ dedupe: `turnfail:${a.id}:${row.failed_turn}`, kind: "wake", cls: "watch", prio: 2, agent: a.id, text: failedTurnPrompt(row.failed_msg ?? "", row.failed_ms) }, now)) {
            this.db.prepare("UPDATE agents SET turnfail_wake_ms = ? WHERE agent = ?").run(now, a.id);
            out.failedTurnWakes++;
          }
        }
      }

      // W4. Background tasks that died with the session or a daemon restart. A live agent is woken; a closed or
      //     errored one is only reported (never reopened for watchdog reasons).
      let stored: BgItem[] = [];
      try { stored = row.bg_json ? JSON.parse(row.bg_json) : []; } catch { stored = []; }
      if (stored.length && (row.bg_boot !== this.boot || ended)) {
        this.db.prepare("UPDATE agents SET bg_json = NULL, bg_boot = NULL WHERE agent = ?").run(a.id);
        const recent = stored.filter((b) => now - Date.parse(b.startedAt) < DAY || !Number.isFinite(Date.parse(b.startedAt)));
        const restart = row.bg_boot !== this.boot;
        this.audit.line({ event: "bg.lost", agent: a.id, items: stored.map((b) => b.id), cause: restart ? "daemon_restart" : "session_ended" });
        if (s.wakeOnBackgroundLoss && recent.length) {
          const dk = `bg:${a.id}:${hash(recent.map((b) => b.id).join(","))}`;
          if (ended) {
            if (this.notify(dk, a.id, "info", 1, "Sentinel: background tasks lost", `Sentinel: ${recent.length} background task(s) of agent ${shortId(a.id)} were lost`,
              `Agent ${a.id} (${a.status}) had ${recent.length} background task(s) running when ${restart ? "the daemon restarted" : "its session ended"}. Sentinel does not reopen it.\n${fence("background tasks", bgLines(recent))}`, now)) out.bgLost++;
          } else if (this.enqueue({ dedupe: dk, kind: "wake", cls: "watch", prio: 2, agent: a.id, text: bgLostPrompt(recent, restart) }, now)) out.bgLost++;
        }
      } else if (!ended && (a.backgroundWork?.count ?? 0) > 0 && bgLists < 10) {
        bgLists++;
        try {
          const items = (await api.listBackground(a.id)).slice(0, 20).map((b) => ({ id: String(b.id).slice(0, 100), kind: oneLine(b.kind, 30), description: b.description ? oneLine(b.description, 160) : null, ...(b.command ? { command: oneLine(b.command, 200) } : {}), startedAt: String(b.startedAt).slice(0, 40) }));
          this.db.prepare("UPDATE agents SET bg_json = ?, bg_boot = ?, updated_ms = ? WHERE agent = ?").run(items.length ? JSON.stringify(items) : null, items.length ? this.boot : null, now, a.id);
        } catch { /* provider without background work support */ }
      } else if (!ended && (a.backgroundWork?.count ?? 0) === 0 && stored.length) {
        this.db.prepare("UPDATE agents SET bg_json = NULL, bg_boot = NULL WHERE agent = ?").run(a.id); // finished normally
      }
      this.db.prepare("UPDATE agents SET status = ?, updated_ms = ? WHERE agent = ?").run(a.status, now, a.id);
    }
    return out;
  }

  /** Delivers due actions: wakes by priority (expectations first), merged per agent; then notices (approvals first). */
  async deliver(api: Api | null, now: number) {
    const s = this.settings;
    const out = { wakes: 0, reopened: 0, notices: 0, pushed: 0, deferred: 0, respawned: 0, failed: 0, suppressed: 0 };
    // Backlog that is too old is suppressed, not delivered late.
    const old = this.db.prepare("SELECT id, agent, cls, ref FROM actions WHERE kind = 'wake' AND cls != 'timed' AND status = 'pending' AND created_ms < ?").all(now - 2 * s.deferMaxMinutes * 60_000) as Array<{ id: number; agent: string; cls: string; ref: string | null }>;
    if (old.length) {
      tx(this.db, () => {
        for (const o of old) this.setAct(o.id, "suppressed", "too_old", now);
        for (const o of old.filter((x) => isResumeCls(x.cls))) this.notify(`resume-dropped:${o.id}`, o.agent, "owner", 2, "Sentinel: resume not delivered",
          `Sentinel could not deliver the steward resume to agent ${shortId(o.agent)}; run it yourself`,
          `The steward resume command for agent ${o.agent} could not be delivered within ${2 * s.deferMaxMinutes} min (agent busy or closed). Run it in that agent's session.`, now);
        // Dropped expectation wakes always reach the owner: one owner notice per agent per hour.
        const byAg = new Map<string, number>();
        for (const o of old.filter((x) => x.cls === "exp")) byAg.set(o.agent, (byAg.get(o.agent) ?? 0) + 1);
        for (const [ag, n] of byAg) this.notify(`dropped:${ag}:${Math.floor(now / HOUR)}`, ag, "owner", 2, "Sentinel: wakes dropped",
          `Sentinel dropped ${n} expectation wake(s) for agent ${shortId(ag)} (waited over ${2 * s.deferMaxMinutes} min)`,
          `Sentinel could not deliver ${n} expectation wake(s) to agent ${ag} within ${2 * s.deferMaxMinutes} min (rate limits, busy agent or held reopen) and dropped them.`, now);
      });
      out.suppressed += old.length; this.audit.line({ event: "wake.suppressed", count: old.length });
    }

    const due = this.db.prepare("SELECT * FROM actions WHERE kind = 'wake' AND cls != 'timed' AND status = 'pending' AND next_ms <= ? ORDER BY prio ASC, id ASC LIMIT 200").all(now) as ActRow[];
    const touched = new Set<string>();   // agents sent a wake in this tick: a timed wake waits for the next one
    const byAgent = new Map<string, ActRow[]>();
    for (const w of due) { const k = w.agent ?? ""; byAgent.set(k, [...(byAgent.get(k) ?? []), w]); }
    // Fairness per lineage root: roots with fewer wakes in the last hour go first.
    const rootOfAct = (agent: string, acts: ActRow[]) => {
      const ref = acts.find((x) => x.cls === "exp" && x.ref)?.ref;
      const r = ref ? (this.db.prepare("SELECT root FROM expectations WHERE id = ?").get(ref) as { root: string } | undefined)?.root : undefined;
      return r ?? this.rootOf(agent);
    };
    const groups = [...byAgent].map(([agent, acts]) => { const root = rootOfAct(agent, acts); return { agent, acts, root, prio: Math.min(...acts.map((x) => x.prio)), used: this.rateCount("wake_root", root, now) }; })
      .sort((a, b) => a.prio - b.prio || a.used - b.used);
    let budget = s.maxActionsPerTick;
    for (const { agent, acts, root } of groups) {
      if (budget <= 0 || !api) break;
      const live = acts.filter((x) => {
        if (!x.ref || x.cls !== "exp") return true;   // only expectation wakes carry an expectation id (W6 resumes carry a request id)
        const e = this.db.prepare("SELECT status FROM expectations WHERE id = ?").get(x.ref) as { status: string } | undefined;
        const ok = !!e && (e.status === "armed" || e.status === "met" || e.status === "exhausted");
        if (!ok) this.setAct(x.id, "dropped", "expectation_closed", now);
        return ok;
      });
      if (!live.length) continue;
      // A resume command must arrive alone, verbatim (a slash command) and first: while one is pending for this agent,
      // its other wakes wait until after it; when it is due, it goes alone and the rest follow on a later tick.
      const resumeAct = live.find((x) => isResumeCls(x.cls));
      if (!resumeAct) {
        const pr = this.db.prepare("SELECT next_ms, created_ms FROM actions WHERE kind = 'wake' AND cls IN ('resume', 'resume_reboot', 'resume_restart') AND status = 'pending' AND agent = ?").get(agent) as { next_ms: number; created_ms: number } | undefined;
        if (pr && now - pr.created_ms < 10 * 60_000) { for (const x of live) this.setAct(x.id, "pending", "after_resume", now, Math.min(Math.max(pr.next_ms, now) + 60_000, pr.created_ms + 10 * 60_000)); continue; }
      } else if (live.length > 1) {
        for (const x of live) if (x !== resumeAct) this.setAct(x.id, "pending", "after_resume", now, now + 60_000);
        live.splice(0, live.length, resumeAct);
      }
      const hasExp = live.some((x) => x.cls === "exp");
      const defer = (reason: string, ms: number) => { for (const x of live) this.setAct(x.id, "pending", reason, now, now + ms); out.deferred++; };
      const isResume = live.length === 1 && isResumeCls(live[0].cls);
      // W6/W6b: the resume of a steward lead after a reboot or daemon restart the runner log shows was requested may
      // reopen the closed lead of a configured registry (the steward binds it; checked again here, at the only place that reopens)
      const rebootResume = isResume && (live[0].cls === "resume_reboot" || live[0].cls === "resume_restart") && s.stewardResumeAfterTriggeredReboot && s.stewardRegistries.some((r) => r.lead === agent);
      const cls = isResume ? "wake_resume" : hasExp ? "wake_exp" : "wake_watch";
      const clsMax = hasExp ? s.maxExpectationWakesPerHour : s.maxWatchdogWakesPerHour;
      const limited = isResume
        ? this.rateCount("wake_resume", agent, now) >= 2
        : this.rateCount("wake", agent, now) >= s.maxWakesPerAgentPerHour || this.rateCount("wake_root", root, now) >= s.maxWakesPerRootPerHour || this.rateCount(cls, null, now) >= clsMax;
      if (limited) {
        if (live.some((x) => x.reason !== "rate_limited")) this.audit.line({ event: "wake.rate_limited", agent, cls, actions: live.length });
        defer("rate_limited", 10 * 60_000); continue;
      }
      budget--;
      const look = await api.getAgent(agent);
      if (look.kind === "error") { defer("api_error", 2 * 60_000); this.audit.line({ event: "wake.lookup_error", agent, error: oneLine(look.error, 120) }); continue; }
      if (look.kind === "notFound") { await this.handleGone(api, agent, live, now, out); continue; }
      const snap = look.agent;
      this.db.prepare("UPDATE agents SET notfound_ms = 0 WHERE agent = ?").run(agent);
      if (snap.archivedAt) { this.onArchive(agent, now); this.stopArchived(agent, now); for (const x of live) this.setAct(x.id, "dropped", "agent_archived", now); continue; }
      const watchOnly = live.every((x) => x.cls !== "exp");
      if (watchOnly && this.optedOut(snap)) {
        for (const x of live) this.setAct(x.id, "skipped", "opt_out", now);
        if (live.some((x) => isResumeCls(x.cls))) this.notify(`resume-optout:${agent}:${this.boot}`, agent, "owner", 2, "Sentinel: resume not sent",
          `Sentinel did not send the steward resume to agent ${shortId(agent)}: it is opted out`, `Agent ${agent} is labelled ${this.settings.optOutLabel}=off, so Sentinel did not send it the steward resume command after the restart.`, now);
        continue;
      }
      const text = live.length === 1 ? live[0].text : mergePrompts(live.map((x) => x.text));
      const oldest = Math.min(...live.map((x) => x.created_ms));
      const tooLong = now - oldest > s.deferMaxMinutes * 60_000;

      const delivered = (reopen: boolean, status: string, landed: boolean) => {
        tx(this.db, () => {
          if (isResume) this.rate("wake_resume", agent, now);
          else { this.rate("wake", agent, now); this.rate(cls, null, now); this.rate("wake_root", root, now); }
          if (reopen) this.rate("reopen", null, now);
          this.db.prepare("UPDATE agents SET woke_ms = ? WHERE agent = ?").run(now, agent);
          for (const x of live) this.setAct(x.id, "sent", landed ? "landed_on_failed_send" : reopen ? "reopened" : null, now);
        });
        touched.add(agent);
        this.audit.line({ event: landed ? "wake.landed" : reopen ? "wake.reopened" : "wake.sent", agent, actions: live.map((x) => x.dedupe), ...(landed ? { try_ms: live[0].try_ms } : {}) });
        if (live[0].cls === "resume_reboot") {
          const req = live[0].ref ?? "?";
          this.audit.line({ event: "steward.resume_after_reboot", phase: "sent", agent, req, reopened: reopen, status });
          this.notify(`rebootresumed:${agent}:${live[0].id}`, agent, "owner", 1, `Box rebooted (requested ${req8(req)}); lead ${shortId(agent)} resumed`,
            `Box rebooted (requested ${req8(req)}); lead ${shortId(agent)} resumed`,
            `The box rebooted after runner request ${req}. Sentinel ${reopen ? `reopened the ${status} lead ${agent}` : `sent lead ${agent}`} the steward resume command (once per boot; setting stewardResumeAfterTriggeredReboot).`, now);
        } else if (live[0].cls === "resume_restart") {
          const req = live[0].ref ?? "?";
          this.audit.line({ event: "steward.resume_after_restart", phase: "sent", agent, req, reopened: reopen, status });
          this.notify(`restartresumed:${agent}:${live[0].id}`, agent, "owner", 1, `Paseo restarted (requested ${req8(req)}); lead ${shortId(agent)} resumed`,
            `Paseo restarted (requested ${req8(req)}); lead ${shortId(agent)} resumed`,
            `The Paseo daemon restarted during runner request ${req}. Sentinel ${reopen ? `reopened the ${status} lead ${agent}` : `sent lead ${agent}`} the steward resume command (once per daemon boot; setting stewardResumeAfterTriggeredReboot).`, now);
        } else if (reopen) this.notify(`reopened:${agent}:${live[0].id}`, agent, "owner", 1, "Sentinel: agent reopened",
          `Sentinel reopened agent ${shortId(agent)} (it was in error) to deliver a wake`, `Agent ${agent} was in error; Sentinel sent it a wake, which restarts its session (reopen cap ${s.maxReopensPerHour}/h).`, now);
        if (reopen) out.reopened++; else out.wakes++;
      };
      // A resume whose earlier send failed may still have landed (the send can fail after the daemon took the message,
      // e.g. "Daemon client closed" while it reopened the closed lead): a turn of the agent since that send began is
      // its delivery; sending it again would resume the lead twice. Exactly one resume per boot and close.
      if (isResume && live[0].try_ms > 0 && this.agentRow(agent, now).turn_before_ms >= live[0].try_ms) { delivered(false, snap.status, true); continue; }

      if (snap.status === "running" || snap.status === "initializing") {
        // Never interrupt a turn: wait for the turn boundary, up to deferMaxMinutes.
        if (tooLong) {
          for (const x of live) this.setAct(x.id, "stale", "busy_too_long", now);
          this.notify(`stale:${agent}:${live[0].id}`, agent, "owner", 2, "Sentinel: agent busy, not woken",
            `Sentinel could not wake agent ${shortId(agent)}: busy over ${s.deferMaxMinutes} min`,
            `Sentinel has a wake for agent ${agent}, but the agent has been busy for over ${s.deferMaxMinutes} min (possibly blocked on an approval).`, now);
          out.failed++;
        } else defer("busy", 60_000);
        continue;
      }

      if (snap.status === "closed" && !rebootResume) {
        // Sentinel never reopens a closed agent (W6/W6b above are the one exception). Closed by a restart -> "paused"; else closed by the owner.
        const row = this.agentRow(agent, now);
        const byRestart = row.alive_boot !== null && row.alive_boot !== this.boot;
        for (const x of live) this.setAct(x.id, "notified", watchOnly ? "closed_watchdog" : byRestart ? "paused_by_restart" : "closed_by_owner", now);
        const names = this.expNames(live);
        this.notify(`closed:${agent}:${Math.floor(now / HOUR)}`, agent, watchOnly ? "info" : "owner", watchOnly ? 1 : 2, byRestart ? "Sentinel: paused by restart" : "Sentinel: agent closed, not reopened",
          `Sentinel: agent ${shortId(agent)} is closed${byRestart ? " since the daemon restart" : ""}; not reopened${names ? ` (expectation ${names})` : ""}. Reopen it to resume.`,
          `Agent ${agent} is closed${byRestart ? " (its session ended with the daemon restart)" : " (closed by the owner or a tool)"}. Sentinel never reopens closed agents${names ? `; expectation(s) ${names} are waiting for it` : ""}. Reopen it yourself if it should continue.`, now);
        out.failed++;
        continue;
      }
      const reopen = snap.status === "error" || snap.status === "closed";
      if (reopen) {
        if (snap.status === "error" && watchOnly && !rebootResume && !s.wakeOnError) { for (const x of live) this.setAct(x.id, "skipped", "wake_on_error_off", now); continue; }
        const gate = this.reopenGate(now, rebootResume);
        if (gate) {
          if (tooLong) {
            for (const x of live) this.setAct(x.id, "stale", gate, now);
            this.notify(`reopenheld:${agent}:${live[0].id}`, agent, "owner", 2, "Sentinel: reopen held back",
              `Sentinel did not reopen agent ${shortId(agent)} (${gate})`, `Sentinel needed to reopen agent ${agent} (${snap.status}) but held back for over ${s.deferMaxMinutes} min: ${gate}.`, now);
            out.failed++;
          } else defer(gate, 5 * 60_000);
          continue;
        }
      }
      let sent = false;
      try { await api.send(agent, text); sent = true; } catch (e) { this.audit.line({ event: "wake.send_failed", agent, error: oneLine((e as Error)?.message, 160) }); }
      if (sent) { delivered(reopen, snap.status, false); continue; }
      // A failed send is never a reason to respawn (unsure). Retry, then tell the owner.
      const attempts = live[0].attempts + 1;
      if (attempts >= 3) {
        for (const x of live) this.setAct(x.id, "failed", "send_failed", now, undefined, attempts);
        this.notify(`wakefail:${agent}:${live[0].id}`, agent, "owner", 2, "Sentinel: could not wake",
          `Sentinel could not wake agent ${shortId(agent)} (send failed 3 times)`, `Sentinel could not deliver a wake to agent ${agent} (${snap.status}) after 3 attempts.`, now);
        out.failed++;
      } else {
        for (const x of live) this.setAct(x.id, "pending", "send_failed", now, now + 2 * 60_000, attempts);
        this.db.prepare(`UPDATE actions SET try_ms = ? WHERE try_ms = 0 AND id IN (${live.map(() => "?").join(",")})`).run(now, ...live.map((x) => x.id));
        out.deferred++;
      }
    }

    await this.deliverTimed(api, now, out, touched);

    // Notices: local channels always; push (ntfy, desk) within class budgets, approvals first.
    const notices = this.db.prepare("SELECT * FROM actions WHERE kind = 'notify' AND status = 'pending' AND next_ms <= ? ORDER BY prio ASC, id ASC LIMIT 50").all(now) as ActRow[];
    for (const n of notices) {
      let msg: { title: string; push: string; body: string };
      try { msg = JSON.parse(n.text); } catch { msg = { title: "Sentinel", push: "Sentinel notice", body: "" }; }
      const channels = await this.sendNotice(api, { ...msg, level: n.level, agent: n.agent, cls: n.cls as NoticeClass }, n.source, now);
      this.setAct(n.id, "sent", channels.join(","), now);
      out.notices++;
      if (channels.includes("ntfy") || channels.includes("desk")) out.pushed++;
    }
    if (await this.flushDigest(api, now)) out.pushed++;
    return out;
  }

  // ---------------------------------------------------------------- W7: timed wakes (fire, deliver)

  /** Due timed wakes become wake actions, one transaction each (status and outbox row together, the dedupe key is the
   *  wake id), so no restart fires one twice. One whose window has passed (Sentinel was not running at its time) is
   *  not delivered late; the owner is told. */
  fireTimed(now: number) {
    const out = { fired: 0, missed: 0 };
    const rows = this.db.prepare("SELECT * FROM timed WHERE status = 'armed' AND at_ms <= ? ORDER BY at_ms ASC LIMIT 100").all(now) as TimedRow[];
    for (const r of rows) {
      tx(this.db, () => {
        const cur = this.db.prepare("SELECT status FROM timed WHERE id = ?").get(r.id) as { status: string } | undefined;
        if (cur?.status !== "armed") return;
        if (now > r.expires_ms) {
          out.missed++;
          this.db.prepare("UPDATE timed SET status = 'missed', reason = 'sentinel_not_running', updated_ms = ? WHERE id = ?").run(now, r.id);
          this.audit.line({ event: "timed.missed", id: r.id, caller: r.caller, target: r.target, name: r.name, at: iso(r.at_ms), late_min: Math.round((now - r.at_ms) / 60_000), prompt_sha256: r.prompt_sha });
          const title = `Timed wake for ${shortId(r.target)} missed (due ${iso(r.at_ms)}; Sentinel was not running)`;
          this.notify(`timed:${r.id}:missed`, r.caller, "owner", 2, title, title,
            `Timed wake "${r.name}" (${r.id}) set by agent ${r.caller} for agent ${r.target} was due at ${iso(r.at_ms)}, but Sentinel was not running then, and its window ended at ${iso(r.expires_ms)}. ` +
            `It was not delivered late. Prompt sha256 ${r.prompt_sha} (the prompt is not shown).`, now);
          return;
        }
        out.fired++;
        this.db.prepare("UPDATE timed SET status = 'queued', fired_ms = ?, updated_ms = ? WHERE id = ?").run(now, now, r.id);
        this.enqueue({ dedupe: `timed:${r.id}`, kind: "wake", cls: "timed", prio: 1, agent: r.target, source: r.caller, ref: r.id, text: timedPrompt(r) }, now);
        this.audit.line({ event: "timed.fired", id: r.id, caller: r.caller, target: r.target, name: r.name, at: iso(r.at_ms), late_s: Math.round((now - r.at_ms) / 1000), prompt_sha256: r.prompt_sha });
      });
    }
    return out;
  }

  /** Delivers fired timed wakes, each alone (never merged), through the wake rules: never reopens a closed or archived
   *  agent, per-agent and timed hourly caps, the memory guard, the reopen gate for an agent in error, a pending
   *  steward resume first. Exactly once: the start of the first send is stamped before it, and a send that failed
   *  (or never returned, the daemon died) is not repeated when the target started a turn since. */
  private async deliverTimed(api: Api | null, now: number, out: Record<string, number>, touched: Set<string>) {
    const s = this.settings;
    const acts = this.db.prepare("SELECT * FROM actions WHERE kind = 'wake' AND cls = 'timed' AND status = 'pending' AND next_ms <= ? ORDER BY id ASC LIMIT 50").all(now) as ActRow[];
    let budget = s.maxActionsPerTick;
    for (const x of acts) {
      const t = (x.ref ? this.db.prepare("SELECT * FROM timed WHERE id = ?").get(x.ref) : undefined) as TimedRow | undefined;
      if (!t || t.status !== "queued") { this.setAct(x.id, "dropped", "timed_closed", now); continue; }
      if (x.try_ms > 0 && this.agentRow(t.target, now).turn_before_ms >= x.try_ms) { this.timedSent(t, x, false, true, now, out); touched.add(t.target); continue; }
      if (now > t.expires_ms) { this.timedFail(t, x.id, x.reason ?? (api ? "expired" : "no_api"), now); out.failed++; continue; }
      if (!api || budget <= 0) continue;
      const defer = (reason: string, ms: number) => { this.setAct(x.id, "pending", reason, now, Math.min(now + ms, t.expires_ms + 1)); out.deferred++; };
      if (touched.has(t.target)) { defer("after_other_wake", 60_000); continue; }
      const pr = this.db.prepare("SELECT created_ms FROM actions WHERE kind = 'wake' AND cls IN ('resume', 'resume_reboot', 'resume_restart') AND status = 'pending' AND agent = ?").get(t.target) as { created_ms: number } | undefined;
      if (pr && now - pr.created_ms < 10 * 60_000) { defer("after_resume", 60_000); continue; }
      if (this.rateCount("wake", t.target, now) >= s.maxWakesPerAgentPerHour || this.rateCount("wake_timed", null, now) >= s.maxTimedWakesPerHour) {
        if (x.reason !== "rate_limited") this.audit.line({ event: "wake.rate_limited", agent: t.target, cls: "timed", actions: 1 });
        defer("rate_limited", 5 * 60_000); continue;
      }
      const m = this.memRatio();
      if (m !== null && m * 100 >= s.memoryGuardPercent) { defer(`memory_${Math.round(m * 100)}pct`, 5 * 60_000); continue; }
      budget--;
      const look = await api.getAgent(t.target);
      if (look.kind === "error") { defer("api_error", 2 * 60_000); this.audit.line({ event: "wake.lookup_error", agent: t.target, error: oneLine(look.error, 120) }); continue; }
      if (look.kind === "notFound") {
        if (x.reason === "confirming_gone") { this.timedFail(t, x.id, "agent_gone", now); out.failed++; } else defer("confirming_gone", GONE_CONFIRM_MS);
        continue;
      }
      const snap = look.agent;
      if (snap.archivedAt) { this.onArchive(t.target, now); this.timedFail(t, x.id, "agent_archived", now); out.failed++; continue; }
      if (t.target !== t.caller && this.optedOut(snap)) { this.timedFail(t, x.id, "opt_out", now); out.failed++; continue; }
      if ((this.db.prepare("SELECT status FROM timed WHERE id = ?").get(t.id) as { status: string }).status !== "queued") { this.setAct(x.id, "dropped", "timed_closed", now); continue; }
      if (snap.status === "closed") {
        // Never reopened. Closed by the daemon restart (it was alive in an earlier boot): wait, within the wake's window,
        // for the owner (or a W6 resume) to reopen it; closed by the owner or a tool: not delivered.
        const row = this.agentRow(t.target, now);
        if (row.alive_boot !== null && row.alive_boot !== this.boot) { defer("paused_by_restart", 60_000); continue; }
        this.timedFail(t, x.id, "agent_closed", now); out.failed++; continue;
      }
      if ((snap.status === "running" || snap.status === "initializing") && t.behavior !== "steer") { defer("busy", 60_000); continue; }
      const reopen = snap.status === "error";
      if (reopen) { const gate = this.reopenGate(now); if (gate) { defer(gate, 5 * 60_000); continue; } }
      this.db.prepare("UPDATE actions SET try_ms = ? WHERE id = ? AND try_ms = 0").run(now, x.id);
      if (!x.try_ms) x.try_ms = now;
      let sent = false;
      try { await api.send(t.target, x.text); sent = true; } catch (e) { this.audit.line({ event: "wake.send_failed", agent: t.target, cls: "timed", error: oneLine((e as Error)?.message, 160) }); }
      if (sent) { this.timedSent(t, x, reopen, false, now, out); touched.add(t.target); continue; }
      const attempts = x.attempts + 1;
      if (attempts >= 3) { this.db.prepare("UPDATE actions SET attempts = ? WHERE id = ?").run(attempts, x.id); this.timedFail(t, x.id, "send_failed", now); out.failed++; }
      else { this.setAct(x.id, "pending", "send_failed", now, Math.min(now + 2 * 60_000, t.expires_ms + 1), attempts); out.deferred++; }
    }
  }

  private timedSent(t: TimedRow, x: ActRow, reopen: boolean, landed: boolean, now: number, out: Record<string, number>) {
    const why = landed ? "landed_on_failed_send" : reopen ? "reopened" : null;
    tx(this.db, () => {
      this.rate("wake", t.target, now); this.rate("wake_timed", null, now);
      if (reopen) this.rate("reopen", null, now);
      this.db.prepare("UPDATE agents SET woke_ms = ? WHERE agent = ?").run(now, t.target);
      this.setAct(x.id, "sent", why, now);
      this.db.prepare("UPDATE timed SET status = 'sent', reason = ?, updated_ms = ? WHERE id = ?").run(why, now, t.id);
      if (reopen) this.notify(`reopened:${t.target}:${x.id}`, t.target, "owner", 1, "Sentinel: agent reopened",
        `Sentinel reopened agent ${shortId(t.target)} (it was in error) to deliver a timed wake`, `Agent ${t.target} was in error; Sentinel sent it timed wake "${t.name}" of agent ${t.caller}, which restarts its session (reopen cap ${this.settings.maxReopensPerHour}/h).`, now);
    });
    this.audit.line({ event: landed ? "wake.landed" : reopen ? "wake.reopened" : "wake.sent", agent: t.target, actions: [x.dedupe], ...(landed ? { try_ms: x.try_ms } : {}) });
    this.audit.line({ event: "timed.sent", id: t.id, caller: t.caller, target: t.target, name: t.name, at: iso(t.at_ms), late_s: Math.round((now - t.at_ms) / 1000), landed, reopened: reopen, behavior: t.behavior, prompt_sha256: t.prompt_sha });
    if (reopen) out.reopened++; else out.wakes++;
  }

  /** Not delivered: one owner notice (fixed template: ids and a reason; never the prompt), the wake is failed. */
  private timedFail(t: TimedRow, actId: number, why: string, now: number) {
    const label = timedWhy(why);
    tx(this.db, () => {
      this.setAct(actId, "failed", why, now);
      this.db.prepare("UPDATE timed SET status = 'failed', reason = ?, updated_ms = ? WHERE id = ?").run(why, now, t.id);
      const title = `Timed wake for ${shortId(t.target)} not delivered: ${label}`;
      this.notify(`timed:${t.id}:failed`, t.caller, "owner", 2, title, title,
        `Timed wake "${t.name}" (${t.id}) set by agent ${t.caller} for agent ${t.target}, due ${iso(t.at_ms)}, was not delivered: ${label} (${why}).` +
        `${label === "agent closed" ? " Sentinel never reopens a closed agent." : ""} Prompt sha256 ${t.prompt_sha} (the prompt is not shown).`, now);
    });
    this.audit.line({ event: "timed.failed", id: t.id, caller: t.caller, target: t.target, name: t.name, why, prompt_sha256: t.prompt_sha });
  }

  private expNames(acts: ActRow[]): string {
    const names = acts.filter((x) => x.ref).map((x) => (this.db.prepare("SELECT name FROM expectations WHERE id = ?").get(x.ref) as { name: string } | undefined)?.name).filter(Boolean);
    return [...new Set(names)].slice(0, 5).join(", ");
  }

  /** The owner agent is not found. Confirm twice, 2+ min apart; then respawn only if every rule allows it. */
  private async handleGone(api: Api, agent: string, live: ActRow[], now: number, out: Record<string, number>) {
    const s = this.settings;
    const row = this.agentRow(agent, now);
    if (row.archived_ms > 0) { this.stopArchived(agent, now); for (const x of live) this.setAct(x.id, "dropped", "agent_archived", now); return; }
    if (row.notfound_ms === 0 || now - row.notfound_ms > HOUR) {
      this.db.prepare("UPDATE agents SET notfound_ms = ? WHERE agent = ?").run(now, agent);
      for (const x of live) this.setAct(x.id, "pending", "confirming_gone", now, now + GONE_CONFIRM_MS);
      out.deferred++;
      return;
    }
    if (now - row.notfound_ms < GONE_CONFIRM_MS) { for (const x of live) this.setAct(x.id, "pending", "confirming_gone", now, row.notfound_ms + GONE_CONFIRM_MS); out.deferred++; return; }
    const expActs = live.filter((x) => x.cls === "exp" && x.ref);
    for (const x of live.filter((y) => y.cls !== "exp")) this.setAct(x.id, "dropped", "agent_gone", now);
    if (!expActs.length) return;
    const exp = this.db.prepare("SELECT * FROM expectations WHERE id = ?").get(expActs[0].ref) as ExpRow | undefined;
    if (!exp) return;
    const mode = respawnMode(exp.mode, exp.mode_now);
    const refusal =
      !s.respawn ? "respawn is off (setting respawn)" :
      exp.cfg_refusal ? `owner config not copyable: ${exp.cfg_refusal}` :
      !exp.cfg_json || !exp.cwd || !exp.provider ? "owner config missing" :
      !mode ? `owner mode ${exp.mode_now ?? exp.mode} is not plan or default` :
      this.rateCount("respawn", exp.root, now, DAY) >= 1 ? "this lineage was already respawned in the last 24 h" :
      this.rateCount("respawn", null, now, DAY) >= s.maxRespawnsPerDay ? "box-wide respawn cap for today reached" : null;
    const gate = refusal ? null : this.reopenGate(now);
    if (gate) { for (const x of expActs) this.setAct(x.id, "pending", gate, now, now + 5 * 60_000); out.deferred++; return; } // transient: keep armed (m12)
    if (refusal) {
      tx(this.db, () => {
        for (const x of expActs) this.setAct(x.id, "failed", "gone_not_respawned", now);
        this.db.prepare("UPDATE expectations SET status = 'orphaned', updated_ms = ? WHERE owner = ? AND status = 'armed'").run(now, agent);
        this.notify(`gone:${agent}`, agent, "owner", 2, "Sentinel: agent gone",
          `Sentinel: agent ${shortId(agent)} is gone; expectation ${exp.name} not restarted`,
          `Agent ${agent} no longer exists (confirmed twice). Its expectation(s) are orphaned; Sentinel did not start a replacement: ${refusal}.`, now);
      });
      this.audit.line({ event: "respawn.refused", agent, expectation: exp.id, why: refusal });
      out.failed++;
      return;
    }
    let cfg = JSON.parse(exp.cfg_json!) as RespawnCfg;
    // The owner may have tightened its config after arming: prefer the current record; arm-time copy only if gone (m13).
    if (this.readCfg) {
      const fresh = await this.readCfg(agent);
      if (fresh.cfg) cfg = fresh.cfg;
      else if (fresh.refusal && !/not readable|missing/.test(fresh.refusal)) {
        for (const x of expActs) this.setAct(x.id, "failed", "gone_not_respawned", now);
        this.notify(`gone:${agent}`, agent, "owner", 2, "Sentinel: agent gone", `Sentinel: agent ${shortId(agent)} is gone; expectation ${exp.name} not restarted`, `Not restarted: ${fresh.refusal}.`, now);
        out.failed++;
        return;
      }
    }
    const key = `sentinel:${exp.id}:${exp.wakes}`;
    for (const x of expActs) this.setAct(x.id, "creating", key, now);
    const text = expActs.length === 1 ? expActs[0].text : mergePrompts(expActs.map((x) => x.text));
    const labels: Record<string, string> = {};
    for (const [k, v] of Object.entries(cfg.labels ?? {})) if (!k.startsWith("sentinel/")) labels[k] = v;
    Object.assign(labels, { "sentinel/respawn-of": agent.slice(0, 64), "sentinel/root": exp.root.slice(0, 64), "sentinel/expectation": exp.id });
    try {
      const newId = await api.create({ provider: exp.provider!, modeId: mode!, cwd: exp.cwd!, title: `sentinel retry ${exp.name}`.slice(0, 80), prompt: respawnPreface(exp) + "\n\n" + text, labels, idempotencyKey: key, cfg });
      tx(this.db, () => {
        this.rate("respawn", exp.root, now); this.rate("reopen", null, now); this.rate("wake", agent, now); this.rate("wake_exp", null, now); this.rate("wake_root", exp.root, now);
        for (const x of expActs) this.setAct(x.id, "sent", `respawned:${newId}`, now);
        this.db.prepare("INSERT INTO lineage (agent, root, created_ms) VALUES (?, ?, ?) ON CONFLICT(agent) DO NOTHING").run(newId, exp.root, now);
        this.db.prepare("UPDATE expectations SET owner = ?, updated_ms = ? WHERE owner = ? AND root = ? AND status = 'armed'").run(newId, now, agent, exp.root);
        this.notify(`respawn:${exp.id}:${newId}`, newId, "owner", 1, "Sentinel: replacement started",
          `Sentinel started agent ${shortId(newId)} to replace gone agent ${shortId(agent)} (${exp.name})`,
          `Agent ${agent} was gone (confirmed twice, not archived). Sentinel started agent ${newId} in ${exp.cwd} (mode ${mode}, the owner's tool policy, system prompt, MCP servers, options and labels) with the stored brief for "${exp.name}".`, now);
      });
      this.audit.line({ event: "wake.respawned", agent, newAgent: newId, expectation: exp.id, mode });
      out.respawned++;
    } catch (e) {
      const attempts = expActs[0].attempts + 1;
      this.audit.line({ event: "wake.respawn_failed", agent, error: oneLine((e as Error)?.message, 160), attempts });
      for (const x of expActs) this.setAct(x.id, attempts >= 3 ? "failed" : "pending", "respawn_failed", now, now + 5 * 60_000, attempts);
      if (attempts >= 3) this.notify(`respawnfail:${exp.id}`, agent, "owner", 2, "Sentinel: replacement failed", `Sentinel could not start a replacement for agent ${shortId(agent)} (${exp.name})`, `Creating the replacement agent failed 3 times: ${oneLine((e as Error)?.message, 160)}`, now);
      out.failed++;
    }
  }

  private async sendNotice(api: Api | null, n: Notice, source: string | null, now: number): Promise<string[]> {
    const s = this.settings;
    const used = ["spool"];
    this.spool.line({ level: n.level, cls: n.cls, agent: n.agent, title: n.title, body: n.body });
    // Never touch a closed agent's session, not even with a timeline item (M7): it stays closed.
    const lastStatus = n.agent ? (this.db.prepare("SELECT status FROM agents WHERE agent = ?").get(n.agent) as { status: string | null } | undefined)?.status : null;
    if (api && n.agent && lastStatus !== "closed") { try { await api.appendTimeline(n.agent, { text: `${n.title}. ${n.body}`, level: n.level }); used.push("timeline"); } catch { /* agent may be gone */ } }
    // Push budgets: approvals, owner (gave up, dropped, closed) and info each have their own, with a
    // per-source cap for owner and info. An owner notice that does not fit is counted into an hourly digest that
    // agents cannot use up (sent by flushDigest).
    const src = source ?? n.agent ?? "-";
    const kind = n.cls === "approval" ? "push_approval" : n.cls === "owner" ? "push_owner" : "push_other";
    const cap = n.cls === "approval" ? s.maxApprovalPushPerHour : n.cls === "owner" ? s.maxOwnerPushPerHour : s.maxOtherPushPerHour;
    const pushOk = this.rateCount(kind, null, now) < cap && (n.cls === "approval" || this.rateCount("push_src", src, now) < s.maxPushPerSourcePerHour);
    if (!pushOk) {
      used.push("push_rate_limited");
      if (n.cls === "owner") setMeta(this.db, "digest_held", String(Number(getMeta(this.db, "digest_held") ?? 0) + 1));
      this.audit.line({ event: "notify.local_only", agent: n.agent, cls: n.cls, title: n.title });
      return used;
    }
    let pushed = false;
    if (n.level >= s.ntfyFromLevel) {
      try { if (await this.push({ title: n.title, push: n.push, level: n.level })) { used.push("ntfy"); pushed = true; } }
      catch (e) { this.audit.line({ event: "notify.ntfy_failed", error: oneLine((e as Error)?.message, 120) }); }
    }
    const desk = s.ownerDeskAgentId;
    if (api && desk && desk !== n.agent && n.level >= s.deskFromLevel) {
      // The desk gets a timeline line from a fixed template, never a prompt.
      try { await api.appendTimeline(desk, { text: `[sentinel] level ${n.level}: ${n.push}`, level: n.level }); used.push("desk"); pushed = true; } catch { /* desk unavailable */ }
    }
    if (pushed) { this.rate(kind, null, now); if (n.cls !== "approval") this.rate("push_src", src, now); }
    this.audit.line({ event: "notify.sent", agent: n.agent, cls: n.cls, level: n.level, title: n.title, channels: used });
    return used;
  }

  /** The reserved owner channel: at most one digest push an hour, whatever agents do. */
  private async flushDigest(api: Api | null, now: number) {
    const held = Number(getMeta(this.db, "digest_held") ?? 0);
    if (!held || this.rateCount("push_digest", null, now) > 0) return false;
    setMeta(this.db, "digest_held", "0");
    this.rate("push_digest", null, now);
    const push = `Sentinel: ${held} owner notice(s) held back by rate limits (gave up, dropped wakes, closed agents); see notices.jsonl`;
    this.spool.line({ level: 2, cls: "digest", title: "Sentinel: digest", body: push });
    try { await this.push({ title: "Sentinel: digest", push, level: 2 }); } catch (e) { this.audit.line({ event: "notify.ntfy_failed", error: oneLine((e as Error)?.message, 120) }); }
    if (api && this.settings.ownerDeskAgentId) { try { await api.appendTimeline(this.settings.ownerDeskAgentId, { text: `[sentinel] level 2: ${push}`, level: 2 }); } catch { /* desk unavailable */ } }
    this.audit.line({ event: "notify.digest", held });
    return true;
  }

  counts() {
    const q = (sql: string) => this.db.prepare(sql).all() as Array<{ k: string; n: number }>;
    return {
      expectations: Object.fromEntries(q("SELECT status AS k, COUNT(*) AS n FROM expectations GROUP BY status").map((r) => [r.k, r.n])),
      actions: Object.fromEntries(q("SELECT status AS k, COUNT(*) AS n FROM actions GROUP BY status").map((r) => [r.k, r.n])),
      timed: Object.fromEntries(q("SELECT status AS k, COUNT(*) AS n FROM timed GROUP BY status").map((r) => [r.k, r.n])),
      pendingPermissions: (this.db.prepare("SELECT COUNT(*) AS n FROM perms").get() as { n: number }).n,
      fileChecks: this.reader.disabled ? "disabled" : `ok (${this.reader.stuck} stuck reads)`,
    };
  }
}

// ---------------------------------------------------------------- prompts (self-contained; other text is fenced)

function briefBlock(r: ExpRow): string {
  const parts: string[] = [];
  if (r.brief) parts.push(`The brief stored with this expectation (written by the agent that set it):\n${fence("brief", r.brief)}`);
  let ptrs: string[] = [];
  try { ptrs = r.pointers ? JSON.parse(r.pointers) : []; } catch { ptrs = []; }
  if (ptrs.length) parts.push(fence("pointers", ptrs.map((p) => `- ${oneLine(p, 300)}`).join("\n")));
  return parts.join("\n\n");
}

export function missPrompt(r: ExpRow, why: string, observed: string): string {
  const check = describe(JSON.parse(r.check_json) as Check);
  const left = r.retries - r.wakes;
  return [
    `[sentinel] Expectation "${r.name}" was MISSED: ${why}. Wake ${r.wakes} of ${r.retries}.`,
    `Set by agent ${r.owner} at ${iso(r.created_ms)}. Check: ${check}.`,
    fence("observed by sentinel", clean(observed, 400)),
    briefBlock(r),
    `What to do now: find out why it did not happen, then fix or re-run the task (long commands in the background). ` +
      `When it is handled, call the expect_done tool with name "${r.name}". Re-arming the same name does not reset the wake budget. ` +
      (left > 0 ? `If nothing changes, Sentinel checks again at ${iso(Date.now() + r.retry_window_ms)} and wakes you at most ${left} more time(s), then tells the owner. ` : `This was the last wake; next time Sentinel tells the owner. `) +
      `If you are blocked (an approval, a missing secret, a root step), say so in one plain line so the owner sees it.`,
  ].filter(Boolean).join("\n\n");
}

export function metPrompt(r: ExpRow, observed: string): string {
  return [
    `[sentinel] Expectation "${r.name}" is MET.`,
    `Check: ${describe(JSON.parse(r.check_json) as Check)}.`,
    fence("observed by sentinel", clean(observed, 400)),
    briefBlock(r),
    `Continue with the planned next step. (Set on_met "none" to skip this wake next time.)`,
  ].filter(Boolean).join("\n\n");
}

function respawnPreface(r: ExpRow): string {
  return `[sentinel] You are a fresh agent started by Sentinel because agent ${r.owner}, which set the expectation below, no longer exists. ` +
    `You have no earlier context beyond this message: read the brief and pointers first, check the current state before changing anything, and keep to the same rules and scope as that agent. ` +
    `If the work looks finished or no longer wanted, stop and say so.`;
}

export function errorPrompt(lastError: string): string {
  return `[sentinel] Your session reported an error and you have stopped.\n\n${fence("error text", clean(lastError, 600) || "(no error text)")}\n\n` +
    `If you were in the middle of a task, check its state and continue, retry, or report plainly what blocks you. Sentinel wakes you once per distinct error.`;
}

export function failedTurnPrompt(msg: string, at: number): string {
  return `[sentinel] Your last turn failed at ${iso(at)} and you have been idle since.\n\n${fence("failure", clean(msg, 600) || "(no message)")}\n\n` +
    `Check the state of your task, then continue, retry, or report what blocks you. Sentinel wakes you at most once every 6 h for failed turns.`;
}

const bgLines = (items: BgItem[]) => items.slice(0, 10).map((b) => `- ${b.kind}${b.description ? `: ${b.description}` : ""}${b.command ? ` [${b.command}]` : ""} (started ${b.startedAt})`).join("\n");

export function bgLostPrompt(items: BgItem[], restart: boolean): string {
  return `[sentinel] Background task(s) you started were still running when ${restart ? "the Paseo daemon restarted" : "your session ended"}, so they were killed and you were not told:\n\n` +
    `${fence("background tasks", bgLines(items))}\n\nCheck whether their work finished (outputs, status files). Re-run what is needed, in the background, or report what is lost.`;
}

const isResumeCls = (cls: string) => cls === "resume" || cls === "resume_reboot" || cls === "resume_restart";

export function mergePrompts(texts: string[]): string {
  const shown = texts.slice(0, 5);
  return `[sentinel] ${texts.length} items need you:\n\n` + shown.map((t, i) => `--- ${i + 1} ---\n${t}`).join("\n\n") +
    (texts.length > shown.length ? `\n\n…and ${texts.length - shown.length} more; call expect_list.` : "");
}

/** W7: to the caller itself the prompt goes verbatim (it may be a slash command); to another agent after one line
 *  that names the caller and the wake. */
export function timedPrompt(r: Pick<TimedRow, "name" | "caller" | "target" | "prompt" | "created_ms" | "at_ms">): string {
  if (r.caller === r.target) return r.prompt;
  return `[sentinel] Timed wake "${r.name}" from agent ${r.caller} (set ${iso(r.created_ms)} for ${iso(r.at_ms)}):\n\n${r.prompt}`;
}

/** The owner-facing reason a timed wake was not delivered (fixed words). */
export function timedWhy(why: string): string {
  if (why === "agent_closed" || why === "paused_by_restart") return "agent closed";
  if (why === "agent_archived") return "agent archived";
  if (why === "agent_gone" || why === "confirming_gone") return "agent gone";
  if (why === "opt_out") return "agent opted out";
  if (why === "send_failed") return "send failed";
  if (why === "busy") return "agent busy";
  if (why === "rate_limited") return "rate limit";
  if (why.startsWith("memory_")) return "memory guard";
  if (why === "hold_after_restart" || why === "reopen_cap") return "reopen held back";
  if (why === "api_error" || why === "no_api") return "daemon API unavailable";
  return "expired";
}

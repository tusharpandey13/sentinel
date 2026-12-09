// W5, the steward watcher: the durable half of an in-session "steward" (a skill whose hooks die with the session).
// The owner lists registry files in settings, each bound to the lead agent that may be woken for it. Sentinel reads
// them and, from files alone, follows up what must outlive the session:
//   1. the daemon started after the registry was armed and the lead is idle -> wake it with the configured resume
//      command (a fixed template: command + registry id), first and alone, so it re-arms its session hooks;
//   2. result lines whose evidence (request id, output/status file name) is not in the timeline -> wake, later owner;
//   3. a state-change line newer than runbook_verified_ms -> wake, later owner;
//   4. the lead closed or gone while armed -> owner (never a reopen), except W6: after a kernel reboot that the runner
//      log shows was requested, the closed lead is reopened with the resume command, once per boot (setting
//      stewardResumeAfterTriggeredReboot); after any other reboot the owner is asked to start it; W6b: the same after
//      a daemon restart (no kernel reboot) while a release step of the runner log was running;
//   5. the same subject failing with the same FAIL line twice in the window -> owner;
//   6. an open request that no armed expectation of the lead names -> wake.
// Declarative only: no shell, no regex from files, every read through the worker Reader under allowedRoots, bounded
// work per tick, wakes and notices aggregated per registry per hour, all text in prompts from validated tokens.
import { basename } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { Reader } from "./reader.ts";
import type { AgentStatusName } from "./checks.ts";
import { checkPath } from "./checks.ts";
import { hash, iso, oneLine } from "./text.ts";
import { tx } from "./store.ts";

export const REG_MAX = 64 * 1024;
export const CHUNK = 256 * 1024;          // log bytes per registry per tick
export const PROBES_MAX = 5;              // output-file tail reads per registry per tick
export const PENDING_MAX = 200;           // tracked results/open requests per registry
export const LIST_MAX = 5;                // ids named in one aggregated wake or notice
export const RECONCILE_MAX = 2 * 1024 * 1024; // log tail re-read when the verbs change or the daemon restarts
export const PENDING_TTL = 4 * 3_600_000;  // a pending item older than this is dropped, not chased
const MIN = 60_000;
export const REBOOT_WINDOW = 15 * MIN;     // W6: a runner reboot line counts if written at most this long before the kernel boot
export const REBOOT_SKEW = 2 * MIN;        // ... or this little after it (btime is derived from the wall clock)
export const REBOOT_DAEMON_MAX = 30 * MIN; // the daemon start belongs to the reboot only if it came up this soon after the kernel
export const REBOOT_TAIL = 256 * 1024;     // log tail searched for the reboot request
/** W6b: runner steps that restart the daemon (a release switch or its undo). "*" stands for letters and digits. */
export const RELEASE_STEPS: readonly string[] = ["IRswitch", "IRfast", "IR*back"];
export const RESTART_WINDOW = 60 * MIN;    // W6b: a release step counts if it started at most this long before the daemon
export const RESTART_END_GRACE = 5 * MIN;  // ... and had not ended more than this long before the daemon came up
const HOUR = 3_600_000;
const DAY = 86_400_000;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const AGENT_RE = /^[A-Za-z0-9_-]{1,64}$/;
const TOKEN_RE = /^[A-Za-z0-9._:+-]{4,120}$/;
const VERB_RE = /^[a-z][a-z0-9_-]{0,20}$/;
/** A registry verb: one word ("end") or a phrase of up to three words ("lease end"). */
const VERB_PHRASE_RE = /^[a-z][a-z0-9_-]{0,20}( [a-z][a-z0-9_-]{0,20}){0,2}$/;
const WORD_RE = /^[A-Za-z][A-Za-z0-9._-]{0,30}$/;
export const PATH_SAFE = /^\/[A-Za-z0-9._/-]{1,500}$/;

export interface Registry {
  version: 1; id: string; status: "armed" | "closed"; lead_agent: string; armed_ms: number;
  log: string; log_start: number; timeline: string; runbook_verified_ms: number | null;
  state_markers: string[]; result_verbs: string[]; open_verbs: string[]; close_verbs: string[];
}

/** Untrusted JSON -> a validated registry bound to `lead`, or a reason. */
export function parseRegistry(text: string, roots: string[], lead: string): { ok: true; reg: Registry } | { ok: false; reason: string } {
  let r: Record<string, unknown>;
  try { r = JSON.parse(text); } catch { return { ok: false, reason: "not JSON" }; }
  if (!r || typeof r !== "object" || Array.isArray(r)) return { ok: false, reason: "not an object" };
  if (r.version !== 1) return { ok: false, reason: "version must be 1" };
  if (typeof r.id !== "string" || !ID_RE.test(r.id)) return { ok: false, reason: "bad id" };
  if (r.status !== "armed" && r.status !== "closed") return { ok: false, reason: "status must be armed or closed" };
  if (typeof r.lead_agent !== "string" || !AGENT_RE.test(r.lead_agent)) return { ok: false, reason: "bad lead_agent" };
  if (r.lead_agent !== lead) return { ok: false, reason: "lead_agent is not the lead configured for this registry" };
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);
  if (num(r.armed_ms) === null) return { ok: false, reason: "bad armed_ms" };
  const path = (v: unknown, name: string) => {
    if (typeof v !== "string" || !PATH_SAFE.test(v)) return { ok: false as const, reason: `${name}: only letters, digits and . _ / -` };
    const c = checkPath(v, roots);
    return c.ok ? c : { ok: false as const, reason: `${name}: ${c.reason}` };
  };
  const log = path(r.log, "log");
  if (!log.ok) return log;
  const tl = path(r.timeline, "timeline");
  if (!tl.ok) return tl;
  const strs = (v: unknown, max: number, dflt: string[], re: RegExp | null) => {
    if (v === undefined) return dflt;
    if (!Array.isArray(v) || v.length > max) return null;
    return v.every((x) => typeof x === "string" && x.length >= 1 && x.length <= 80 && !/[\r\n\0]/.test(x) && (!re || re.test(x))) ? (v as string[]) : null;
  };
  const markers = strs(r.state_markers, 10, [], null);
  const results = strs(r.result_verbs, 5, ["end", "refused"], VERB_PHRASE_RE);
  const opens = strs(r.open_verbs, 5, ["ask"], VERB_PHRASE_RE);
  const closes = strs(r.close_verbs, 5, [], VERB_PHRASE_RE);
  if (!markers || !results || !opens || !closes) return { ok: false, reason: "state_markers (short strings), result_verbs/open_verbs/close_verbs (lowercase words or phrases)" };
  return { ok: true, reg: {
    version: 1, id: r.id, status: r.status, lead_agent: r.lead_agent, armed_ms: num(r.armed_ms)!, log: log.path, log_start: num(r.log_start) ?? 0,
    timeline: tl.path, runbook_verified_ms: num(r.runbook_verified_ms), state_markers: markers, result_verbs: results, open_verbs: opens,
    close_verbs: closes,
  } };
}

export interface LogLine { ms: number; req: string; verb: string; rest: string; raw: string }

/** "<ISO time> <request id> <verb> <payload>" -> fields, or null. */
export function parseLogLine(line: string): LogLine | null {
  const m = /^(\S+) (\S+) (\S+)(?: (.*))?$/.exec(line);
  if (!m) return null;
  const ms = Date.parse(m[1]);
  if (!Number.isFinite(ms) || !TOKEN_RE.test(m[2]) || !VERB_RE.test(m[3])) return null;
  return { ms, req: m[2], verb: m[3], rest: m[4] ?? "", raw: line };
}

/** The line's verb phrase: "verb word" when the token after it is an id or key=value ("lease end 1a2b", "op end
 *  rc=0"), else "verb word next" (so "lease end requested ..." is not "lease end"). */
export function phraseOf(l: LogLine): string {
  const w = l.rest.split(/\s+/).filter(Boolean);
  if (!w.length) return l.verb;
  const nxt = w[1] ?? "";
  return /^[a-z]+$/.test(nxt) ? `${l.verb} ${w[0]} ${nxt}` : `${l.verb} ${w[0]}`;
}

/** One-word entries match the verb; phrases match the line's verb phrase exactly. */
export function hasVerb(l: LogLine, verbs: string[]): boolean {
  return verbs.some((v) => (v.includes(" ") ? phraseOf(l) === v : l.verb === v));
}

/** Tokens a timeline row may cite for this result: the request id and the basenames of output=/status= files. */
export function evidenceOf(l: LogLine): string[] {
  const ev = [l.req];
  for (const k of ["output", "status"]) {
    const m = new RegExp(`\\b${k}=(/\\S+)`).exec(l.rest);
    if (m) { const b = basename(m[1]); if (TOKEN_RE.test(b)) ev.push(b); }
  }
  return ev;
}

/** Up to 3 plain words of the payload before the first id, number, path or key=value: "job deploy". */
export function subjectOf(l: LogLine): string {
  const words: string[] = [];
  for (const w of l.rest.split(/\s+/)) {
    if (!w) continue;
    if (!WORD_RE.test(w) || /\d/.test(w)) break;
    words.push(w);
    if (words.length >= 3) break;
  }
  return words.join(" ");
}

export function failed(l: LogLine): boolean {
  if (l.verb === "refused") return true;
  const m = /\brc=([A-Za-z0-9-]+)/.exec(l.rest);
  return !!m && m[1] !== "0";
}

export function outputPath(l: LogLine): string | null {
  const m = /\boutput=(\/\S+)/.exec(l.rest);
  return m && PATH_SAFE.test(m[1]) ? m[1] : null;
}

/** The last "FAIL:" / "REFUSED:" line of an output tail, digits masked, for the recurrence key. */
export function failLine(tail: string): string | null {
  let last: string | null = null;
  for (const ln of tail.split("\n")) if (ln.startsWith("FAIL:") || ln.startsWith("REFUSED:")) last = ln;
  return last === null ? null : oneLine(last.replace(/\d+/g, "#"), 160);
}

/** Whole tokens of a text, for evidence matching (no substring hits). */
export function tokens(text: string): Set<string> {
  return new Set(text.split(/[^A-Za-z0-9._:+-]+/).filter((t) => t.length >= 4));
}

export const STEWARD_SCHEMA = `
CREATE TABLE IF NOT EXISTS steward_log (key TEXT PRIMARY KEY, regpath TEXT NOT NULL, offset INTEGER NOT NULL, ino INTEGER,
  change_first_ms INTEGER NOT NULL DEFAULT 0, change_last_ms INTEGER NOT NULL DEFAULT 0, updated_ms INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS steward_pending (key TEXT NOT NULL, req TEXT NOT NULL, kind TEXT NOT NULL, line_ms INTEGER NOT NULL,
  evidence TEXT NOT NULL, subject TEXT NOT NULL, stage INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (key, req, kind));
CREATE TABLE IF NOT EXISTS steward_fail (key TEXT NOT NULL, req TEXT NOT NULL, fkey TEXT NOT NULL, ms INTEGER NOT NULL, PRIMARY KEY (key, req));
CREATE TABLE IF NOT EXISTS steward_reboot (key TEXT NOT NULL, kboot TEXT NOT NULL, daemon_boot TEXT NOT NULL, outcome TEXT NOT NULL,
  req TEXT, dedupe TEXT, ms INTEGER NOT NULL, PRIMARY KEY (key, kboot));
`;

export function ensureStewardSchema(db: DatabaseSync) {
  db.exec(STEWARD_SCHEMA);
  // 0.3.0 installs had steward_log without the reconcile columns
  const cols = new Set((db.prepare("PRAGMA table_info(steward_log)").all() as Array<{ name: string }>).map((x) => x.name));
  if (!cols.has("verbs_sig")) db.exec("ALTER TABLE steward_log ADD COLUMN verbs_sig TEXT");
  if (!cols.has("rec_boot")) db.exec("ALTER TABLE steward_log ADD COLUMN rec_boot TEXT");
}

/** Ids whose result or close line is in the last RECONCILE_MAX bytes of the log (two 1 MB reads at most). */
async function terminalIds(c: StewardCtx, reg: Registry): Promise<Set<string> | null> {
  const st = await c.reader.probe({ path: reg.log, roots: c.roots });
  if (!st.ok) return null;
  const ids = new Set<string>();
  let start = Math.max(0, st.size - RECONCILE_MAX);  // a partial first line simply fails to parse
  for (let i = 0; i < 2 && start < st.size; i++) {
    const r = await c.reader.probe({ path: reg.log, roots: c.roots, start, len: 1024 * 1024, cut: true });
    if (!r.ok || !r.cut) break;
    for (const raw of (r.text ?? "").split("\n")) {
      const l = parseLogLine(raw);
      if (l && (hasVerb(l, reg.result_verbs) || hasVerb(l, reg.close_verbs))) ids.add(l.req);
    }
    start = (r.start ?? start) + r.cut;
  }
  return ids;
}

/** W6: the runner request this kernel boot carried out, or why there is none. Evidence is a "start reboot" line or an
 *  "end reboot" line that did not fail (rc=0 or no rc), written within REBOOT_WINDOW before the kernel boot (REBOOT_SKEW
 *  after it at most) and not before the registry was armed. A request whose "end reboot" failed is no evidence. */
export function rebootEvidence(text: string, kernelBootMs: number, armedMs: number): { req: string; ms: number } | { req: null; why: string } {
  const byReq = new Map<string, { ms: number; failed: boolean }>();
  let stale = 0;
  for (const raw of text.split("\n")) {
    const l = parseLogLine(raw);
    if (!l || (l.verb !== "start" && l.verb !== "end")) continue;
    const ph = phraseOf(l);
    if (ph !== "start reboot" && ph !== "end reboot") continue;
    if (l.ms < kernelBootMs - REBOOT_WINDOW || l.ms > kernelBootMs + REBOOT_SKEW || l.ms < armedMs) { stale++; continue; }
    const e = byReq.get(l.req) ?? { ms: 0, failed: false };
    if (ph === "end reboot" && failed(l)) e.failed = true;
    e.ms = Math.max(e.ms, l.ms);
    byReq.set(l.req, e);
  }
  let best: { req: string; ms: number } | null = null;
  for (const [req, e] of byReq) if (!e.failed && (!best || e.ms > best.ms)) best = { req, ms: e.ms };
  if (best) return best;
  return { req: null, why: byReq.size ? "reboot request failed" : stale ? "reboot line outside the window or before the registry was armed" : "no reboot line" };
}

/** W6b: is this runner step name one of RELEASE_STEPS? */
export function isReleaseStep(name: string): boolean {
  return RELEASE_STEPS.some((p) => {
    const i = p.indexOf("*");
    if (i < 0) return name === p;
    const pre = p.slice(0, i), suf = p.slice(i + 1);
    return name.length >= pre.length + suf.length && name.startsWith(pre) && name.endsWith(suf) && /^[A-Za-z0-9]*$/.test(name.slice(pre.length, name.length - suf.length));
  });
}

/** W6b: the release step this daemon restart belongs to, or why there is none. Evidence is a "start run-step <step>"
 *  line of a RELEASE_STEPS step, written before the daemon came up, at most RESTART_WINDOW before it and not before
 *  the registry was armed. The step may still be running or end after the daemon is back (its rc does not matter: the
 *  restart was its doing), but a step whose "end run-step" line is more than RESTART_END_GRACE before the daemon came
 *  up had finished before the restart and is no evidence. The latest qualifying start wins. */
export function restartEvidence(text: string, daemonBootMs: number, armedMs: number): { req: string; ms: number; step: string } | { req: null; why: string } {
  const starts = new Map<string, { ms: number; step: string }>();
  const ends = new Map<string, number>();
  for (const raw of text.split("\n")) {
    const l = parseLogLine(raw);
    if (!l || (l.verb !== "start" && l.verb !== "end")) continue;
    const w = l.rest.split(/\s+/);
    if (w[0] !== "run-step" || !w[1] || !isReleaseStep(w[1])) continue;
    if (l.verb === "start") starts.set(l.req, { ms: l.ms, step: w[1] });
    else ends.set(l.req, Math.max(ends.get(l.req) ?? 0, l.ms));
  }
  let best: { req: string; ms: number; step: string } | null = null;
  let stale = 0, ended = 0;
  for (const [req, x] of starts) {
    if (x.ms > daemonBootMs || x.ms < daemonBootMs - RESTART_WINDOW || x.ms < armedMs) { stale++; continue; }
    const e = ends.get(req);
    if (e !== undefined && e < daemonBootMs - RESTART_END_GRACE) { ended++; continue; }
    if (!best || x.ms > best.ms) best = { req, ms: x.ms, step: x.step };
  }
  if (best) return best;
  return { req: null, why: ended ? "the release step ended before the restart" : stale ? "release step outside the window or before the registry was armed" : "no release step line" };
}

/** A request id's distinctive part for a phone title: the hex after the last "-", else the id; 8 characters. */
export const req8 = (req: string) => (req.includes("-") ? req.slice(req.lastIndexOf("-") + 1) : req).slice(0, 8);

const list = (reqs: string[]) => reqs.slice(0, LIST_MAX).join(", ") + (reqs.length > LIST_MAX ? ` and ${reqs.length - LIST_MAX} more` : "");
const resumeHint = (resume: string, id: string) => (resume ? ` If your steward's hooks are gone (restart, /clear), run \`${resume} ${id}\` first.` : "");

export function rowPrompt(regId: string, reqs: string[], mins: number, timeline: string, resume: string): string {
  return `[sentinel] Incident ${regId}: ${reqs.length} runner result(s) have no timeline row after ${mins} min: ${list(reqs)}.\n\n` +
    `Timeline: ${timeline}. Your steward's sync writes these rows.${resumeHint(resume, regId)} Then add the judgment each result needs.`;
}
export function verifyPrompt(regId: string, changeMs: number, verifiedMs: number | null, resume: string): string {
  return `[sentinel] Incident ${regId}: a state change at ${iso(changeMs)} is newer than the runbook's last verification (${verifiedMs ? iso(verifiedMs) : "never"}). ` +
    `Re-verify the runbook's live state and push.${resumeHint(resume, regId)}`;
}
export function watchdogPrompt(regId: string, reqs: string[], log: string): string {
  return `[sentinel] Incident ${regId}: ${reqs.length} open request(s) have no armed expectation watching them: ${list(reqs)}.\n\n` +
    `Call the expect tool for each: check {type: "log_line", path: "${log}", contains: "<request id> "}, a deadline, and on_miss.brief written for a reader with no context.`;
}

export interface StewardEntry { path: string; lead: string }
export interface StewardCtx {
  db: DatabaseSync; reader: Reader; roots: string[]; bootMs: number; boot: string;
  /** The kernel boot (boot_id, btime), read once at plugin start; null when unknown (W6 then stays off). */
  kernel: { id: string; ms: number } | null;
  statusOf: ((id: string) => AgentStatusName) | null;
  closedMs: (agent: string) => number;
  enqueueWake: (dedupe: string, agent: string, text: string, cls: string, prio: number, ref?: string) => boolean;
  notifyOwner: (dedupe: string, agent: string | null, level: number, title: string, push: string, body: string) => boolean;
  audit: (e: Record<string, unknown>) => void;
  settings: { registries: StewardEntry[]; resume: string; rebootResume: boolean; rowMin: number; ownerMin: number; verifyMin: number; watchdogMin: number; recurrenceHours: number };
}

/** One pass over every listed registry. Never throws (errors are audited); returns counts. */
export async function stewardTick(c: StewardCtx, now: number): Promise<Record<string, number>> {
  const out = { registries: 0, resumes: 0, rebootResumes: 0, restartResumes: 0, rebootNotices: 0, rowWakes: 0, ownerNotices: 0, verifyWakes: 0, watchdogWakes: 0, recurrences: 0, invalid: 0, lines: 0 };
  for (const e of c.settings.registries.slice(0, 8)) {
    try { await oneRegistry(c, e, now, out); }
    catch (err) { c.audit({ event: "steward.error", registry: e.path, error: oneLine((err as Error)?.message ?? err, 160) }); }
  }
  return out;
}

/** One resume per daemon boot and lead close, whoever queued it (W5, W6, W6b): the dedupe carries the lead's close
 *  time, so a close observed only after a resume was queued would otherwise let W5 queue a second one for the same
 *  close. The latest resume of this boot covers the lead while it is pending, and once sent until the lead is closed
 *  again (by the owner) after its delivery. */
function resumeCovers(c: StewardCtx, key: string, lead: string): boolean {
  const pre = `steward:resume:${key}:${c.boot}:`;
  const a = c.db.prepare("SELECT status, updated_ms FROM actions WHERE kind = 'wake' AND agent = ? AND substr(dedupe, 1, ?) = ? ORDER BY id DESC LIMIT 1")
    .get(lead, pre.length, pre) as { status: string; updated_ms: number } | undefined;
  if (!a) return false;
  return a.status === "pending" || (a.status === "sent" && c.closedMs(lead) <= a.updated_ms);
}

type DecisionRow ={ outcome: string; daemon_boot: string; dedupe: string | null };

/** A decision already taken in this daemon boot: true while it still covers the lead (a notice sent, or the resume on
 *  its way); a lead closed after the resume was sent is W5 again. */
function decided(c: StewardCtx, row: DecisionRow): boolean {
  if (row.outcome === "notified") return true;
  if (row.outcome === "resumed" && row.dedupe) {
    const a = c.db.prepare("SELECT status FROM actions WHERE dedupe = ?").get(row.dedupe) as { status: string } | undefined;
    return a?.status === "pending";
  }
  return false;
}

/** W6 and W6b. Returns true when it handled the lead this tick (the W5 "lead not running" notice is then not sent).
 *  Acts only when the setting is on, a resume command is set, the kernel boot is known and the lead's status is known.
 *  W6: the daemon came up within REBOOT_DAEMON_MAX of the kernel boot (its first start in that boot): decides once per
 *  (registry, kernel boot): lead closed + reboot evidence -> the resume wake, which delivery may send to the closed lead
 *  (a reopen); lead closed without evidence -> one owner notice; any other status -> recorded, W5 as before.
 *  W6b: any other daemon start (a restart without a kernel reboot): decides once per (registry, daemon boot): lead
 *  closed + release step evidence -> the same resume (cls resume_restart); otherwise recorded and W5 as before. */
async function rebootStep(c: StewardCtx, reg: Registry, key: string, regPath: string, st: AgentStatusName | null, out: Record<string, number>): Promise<boolean> {
  const s = c.settings;
  const k = c.kernel;
  if (!s.rebootResume || !s.resume || !k || st === null) return false;
  const getRow = (kboot: string) => c.db.prepare("SELECT outcome, daemon_boot, dedupe FROM steward_reboot WHERE key = ? AND kboot = ?").get(key, kboot) as DecisionRow | undefined;
  const record = (kboot: string, outcome: string, req: string | null, dedupe: string | null) =>
    c.db.prepare("INSERT OR IGNORE INTO steward_reboot (key, kboot, daemon_boot, outcome, req, dedupe, ms) VALUES (?, ?, ?, ?, ?, ?, ?)").run(key, kboot, c.boot, outcome, req, dedupe, c.bootMs);
  // the same dedupe as the W5 resume (1): one resume per daemon boot and lead close, whichever comes first
  const dedupe = `steward:resume:${key}:${c.boot}:${c.closedMs(reg.lead_agent)}`;
  const lead8 = reg.lead_agent.slice(0, 8);

  const kRow = c.bootMs - k.ms <= REBOOT_DAEMON_MAX ? getRow(k.id) : undefined;
  if (c.bootMs - k.ms <= REBOOT_DAEMON_MAX && (!kRow || kRow.daemon_boot === c.boot)) {
    // W6: the first daemon start of this kernel boot
    if (kRow) return decided(c, kRow);
    if (st === "gone") return false;      // not listed (yet): decide when it is
    if (st !== "closed") { record(k.id, `lead_${st}`, null, null); return false; }
    const t = await c.reader.probe({ path: reg.log, roots: c.roots, tail: REBOOT_TAIL });
    const ev = t.ok ? rebootEvidence(t.text ?? "", k.ms, reg.armed_ms) : { req: null, why: `runner log not readable (${t.reason ?? "?"})` };
    if (ev.req !== null) {
      const queued = c.enqueueWake(dedupe, reg.lead_agent, `${s.resume} ${reg.id}`, "resume_reboot", 0, ev.req);
      record(k.id, queued ? "resumed" : "resume_exists", ev.req, dedupe);
      c.audit({ event: "steward.resume_after_reboot", phase: queued ? "queued" : "already_queued", registry: regPath, incident: reg.id, lead: reg.lead_agent,
        req: ev.req, line: iso(ev.ms), kernel_boot: iso(k.ms) });
      if (queued) out.rebootResumes++;
      return queued;
    }
    const cmd = `${s.resume} ${reg.id}`;
    const sent = c.notifyOwner(`steward:reboot:${key}:${k.id}`, reg.lead_agent, 2, "Box rebooted unexpectedly: start the incident lead",
      `Sentinel: box rebooted with no runner request; incident ${reg.id} lead ${lead8} is closed: open it and run ${cmd}`,
      `The box rebooted at ${iso(k.ms)} and the runner log ${reg.log} has no reboot request for it (${ev.why}). Incident ${reg.id} is armed and its lead agent ${reg.lead_agent} is closed. Sentinel does not reopen it after a reboot it cannot account for: open the lead and run \`${cmd}\`.`);
    record(k.id, "notified", null, null);
    c.audit({ event: "steward.reboot_untriggered", registry: regPath, incident: reg.id, lead: reg.lead_agent, why: ev.why, kernel_boot: iso(k.ms) });
    if (sent) { out.rebootNotices++; out.ownerNotices++; }
    return true;
  }

  // W6b: a daemon restart without a kernel reboot (or a later one in the same kernel boot)
  const dk = `restart:${c.boot}`;
  const dRow = getRow(dk);
  if (dRow) return decided(c, dRow);
  if (st === "gone") return false;
  if (st !== "closed") { record(dk, `lead_${st}`, null, null); return false; }
  const t = await c.reader.probe({ path: reg.log, roots: c.roots, tail: REBOOT_TAIL });
  const ev = t.ok ? restartEvidence(t.text ?? "", c.bootMs, reg.armed_ms) : { req: null, why: `runner log not readable (${t.reason ?? "?"})` };
  if (ev.req !== null) {
    const queued = c.enqueueWake(dedupe, reg.lead_agent, `${s.resume} ${reg.id}`, "resume_restart", 0, ev.req);
    record(dk, queued ? "resumed" : "resume_exists", ev.req, dedupe);
    c.audit({ event: "steward.resume_after_restart", phase: queued ? "queued" : "already_queued", registry: regPath, incident: reg.id, lead: reg.lead_agent,
      req: ev.req, step: ev.step, line: iso(ev.ms), daemon_boot: iso(c.bootMs) });
    if (queued) out.restartResumes++;
    return queued;
  }
  // not requested: W5 tells the owner to start the lead, as before
  record(dk, "untriggered", null, null);
  c.audit({ event: "steward.restart_untriggered", registry: regPath, incident: reg.id, lead: reg.lead_agent, why: ev.why, daemon_boot: iso(c.bootMs) });
  return false;
}

type Op = { open?: LogLine; result?: LogLine; close?: LogLine; fail?: { l: LogLine; fkey: string; subject: string; line: string } };

async function oneRegistry(c: StewardCtx, e: StewardEntry, now: number, out: Record<string, number>) {
  const p = checkPath(e.path, c.roots);
  if (!p.ok) { out.invalid++; return; }
  const f = await c.reader.probe({ path: p.path, roots: c.roots, tail: REG_MAX });
  if (!f.ok || f.text === undefined) return;
  if (f.size > REG_MAX) { out.invalid++; c.audit({ event: "steward.invalid", registry: p.path, reason: "registry over 64 KB" }); return; }
  const parsed = parseRegistry(f.text, c.roots, e.lead);
  if (!parsed.ok) { out.invalid++; c.audit({ event: "steward.invalid", registry: p.path, reason: parsed.reason }); return; }
  const reg = parsed.reg;
  const regpath = hash(p.path);
  const key = hash(`${p.path}|${reg.log}`);
  if (reg.status !== "armed") return;
  out.registries++;
  const s = c.settings;
  const st = c.statusOf ? c.statusOf(reg.lead_agent) : null;
  const hourB = Math.floor(now / HOUR);

  // W6/W6b: the first look at the lead after a kernel reboot (once per kernel boot) or a daemon restart (once per boot)
  const afterReboot = await rebootStep(c, reg, key, p.path, st, out);

  // 4. the lead is closed or gone: tell the owner, never reopen (W6/W6b above are the one exception)
  if ((st === "closed" || st === "gone" || st === "archived") && !afterReboot) {
    if (c.notifyOwner(`steward:lead:${key}:${st}:${c.boot}`, st === "gone" ? null : reg.lead_agent, 2, "Sentinel: incident lead not running",
      `Sentinel: the lead of incident ${reg.id} is ${st}; reopen it${s.resume ? `, then run ${s.resume} ${reg.id}` : ""}`,
      `Incident ${reg.id} is armed, but its lead agent ${reg.lead_agent} is ${st}. Sentinel never reopens agents.${s.resume ? ` Reopen it and run \`${s.resume} ${reg.id}\` so its hooks are re-armed.` : ""}`)) out.ownerNotices++;
  }
  // 1. re-arm after a daemon restart: first, alone, once per boot (again after the owner reopens a closed lead)
  if (s.resume && reg.armed_ms < c.bootMs && st === "idle" && !resumeCovers(c, key, reg.lead_agent)) {
    if (c.enqueueWake(`steward:resume:${key}:${c.boot}:${c.closedMs(reg.lead_agent)}`, reg.lead_agent, `${s.resume} ${reg.id}`, "resume", 0)) out.resumes++;
  }

  // reconcile: when the verbs change (a pending item may have ended under a verb we did not know) or the daemon
  // restarted, close open items whose result or close line is already in the log tail
  const sig = hash(JSON.stringify([reg.result_verbs, reg.close_verbs, reg.open_verbs]));
  const prev = c.db.prepare("SELECT verbs_sig, rec_boot FROM steward_log WHERE key = ?").get(key) as { verbs_sig: string | null; rec_boot: string | null } | undefined;
  if (prev && (prev.verbs_sig !== sig || prev.rec_boot !== c.boot)) {
    const done = await terminalIds(c, reg);
    if (done) {
      tx(c.db, () => {
        let closed = 0;
        for (const o of c.db.prepare("SELECT req FROM steward_pending WHERE key = ? AND kind = 'open'").all(key) as Array<{ req: string }>) {
          if (done.has(o.req)) closed += Number(c.db.prepare("DELETE FROM steward_pending WHERE key = ? AND req = ? AND kind = 'open'").run(key, o.req).changes);
        }
        c.db.prepare("UPDATE steward_log SET verbs_sig = ?, rec_boot = ? WHERE key = ?").run(sig, c.boot, key);
        if (closed) c.audit({ event: "steward.reconciled", registry: p.path, closed });
      });
    }
  }

  // read one bounded chunk of new log lines (byte offsets from the worker; giant lines skipped)
  tx(c.db, () => {
    c.db.prepare("DELETE FROM steward_pending WHERE key IN (SELECT key FROM steward_log WHERE regpath = ? AND key != ?)").run(regpath, key);
    c.db.prepare("DELETE FROM steward_fail WHERE key IN (SELECT key FROM steward_log WHERE regpath = ? AND key != ?)").run(regpath, key);
    c.db.prepare("DELETE FROM steward_log WHERE regpath = ? AND key != ?").run(regpath, key);
  });
  const row = c.db.prepare("SELECT offset, ino, change_first_ms, change_last_ms FROM steward_log WHERE key = ?").get(key) as
    { offset: number; ino: number | null; change_first_ms: number; change_last_ms: number } | undefined;
  const r = await c.reader.probe({ path: reg.log, roots: c.roots, start: row ? row.offset : reg.log_start, len: CHUNK, ino: row?.ino ?? undefined, cut: true });
  let first = row?.change_first_ms ?? 0;
  let last = row?.change_last_ms ?? 0;
  const ops: Op[] = [];
  let offset = row ? row.offset : reg.log_start;
  if (r.ok) {
    offset = (r.start ?? 0) + (r.cut ?? 0);
    let probes = 0;
    for (const raw of (r.text ?? "").split("\n")) {
      const l = parseLogLine(raw);
      if (!l || l.ms < reg.armed_ms || l.ms > now + 5 * MIN) continue;
      out.lines++;
      if (reg.state_markers.some((m) => raw.includes(m)) && l.ms > (reg.runbook_verified_ms ?? 0)) { first = first || l.ms; last = Math.max(last, l.ms); }
      const isResult = hasVerb(l, reg.result_verbs);
      const isClose = !isResult && hasVerb(l, reg.close_verbs);
      if (!isResult && !isClose && hasVerb(l, reg.open_verbs)) ops.push({ open: l });
      if (isClose) ops.push({ close: l });
      if (isResult) {
        ops.push({ result: l });
        const op = failed(l) ? outputPath(l) : null;
        if (op && probes < PROBES_MAX) {
          probes++;
          const t = await c.reader.probe({ path: op, roots: c.roots, tail: 64 * 1024 });
          const fl = t.ok ? failLine(t.text ?? "") : null;
          const subject = subjectOf(l);
          if (fl) ops.push({ fail: { l, fkey: hash(`${subject}|${fl}`), subject, line: fl } });
        }
      }
    }
  }
  if (reg.runbook_verified_ms !== null && reg.runbook_verified_ms >= last) { first = 0; last = 0; }
  else if (reg.runbook_verified_ms !== null && first && reg.runbook_verified_ms >= first) first = last;

  // apply in one transaction
  const fresh: Array<{ fkey: string; subject: string; line: string }> = [];
  let overflow = 0;
  tx(c.db, () => {
    const count = () => (c.db.prepare("SELECT COUNT(*) AS n FROM steward_pending WHERE key = ?").get(key) as { n: number }).n;
    const ins = c.db.prepare(`INSERT OR IGNORE INTO steward_pending (key, req, kind, line_ms, evidence, subject) VALUES (?, ?, ?, ?, ?, ?)`);
    let n = count();
    for (const o of ops) {
      if (o.open) { if (n < PENDING_MAX) n += Number(ins.run(key, o.open.req, "open", o.open.ms, JSON.stringify([o.open.req]), subjectOf(o.open)).changes); else overflow++; }
      if (o.close) n -= Number(c.db.prepare("DELETE FROM steward_pending WHERE key = ? AND req = ? AND kind = 'open'").run(key, o.close.req).changes);
      if (o.result) {
        n -= Number(c.db.prepare("DELETE FROM steward_pending WHERE key = ? AND req = ? AND kind = 'open'").run(key, o.result.req).changes);
        if (n < PENDING_MAX) n += Number(ins.run(key, o.result.req, "row", o.result.ms, JSON.stringify(evidenceOf(o.result)), subjectOf(o.result)).changes); else overflow++;
      }
      if (o.fail && Number(c.db.prepare("INSERT OR IGNORE INTO steward_fail (key, req, fkey, ms) VALUES (?, ?, ?, ?)").run(key, o.fail.l.req, o.fail.fkey, o.fail.l.ms).changes)) fresh.push(o.fail);
    }
    c.db.prepare(`INSERT INTO steward_log (key, regpath, offset, ino, change_first_ms, change_last_ms, updated_ms) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET offset = excluded.offset, ino = excluded.ino, change_first_ms = excluded.change_first_ms,
      change_last_ms = excluded.change_last_ms, updated_ms = excluded.updated_ms`).run(key, regpath, offset, r.ok ? r.ino : (row?.ino ?? null), first, last, now);
    if (!prev) c.db.prepare("UPDATE steward_log SET verbs_sig = ?, rec_boot = ? WHERE key = ?").run(sig, c.boot, key);
    c.db.prepare("DELETE FROM steward_fail WHERE ms < ?").run(now - 7 * DAY);
    c.db.prepare("DELETE FROM steward_pending WHERE key = ? AND line_ms < ?").run(key, now - PENDING_TTL);
  });
  if (overflow && c.notifyOwner(`steward:overflow:${key}:${hourB}`, reg.lead_agent, 2, "Sentinel: steward backlog full",
    `Sentinel: incident ${reg.id}: over ${PENDING_MAX} results or requests pending; newer ones are not tracked`,
    `Incident ${reg.id}: Sentinel tracks at most ${PENDING_MAX} pending results and open requests; ${overflow} more were not tracked this tick.`)) out.ownerNotices++;

  // 5. recurrence: one notice per registry per hour
  for (const fr of fresh) {
    const n = (c.db.prepare("SELECT COUNT(*) AS n FROM steward_fail WHERE key = ? AND fkey = ? AND ms > ?").get(key, fr.fkey, now - s.recurrenceHours * HOUR) as { n: number }).n;
    if (n >= 2 && c.notifyOwner(`steward:rec:${key}:${hourB}`, reg.lead_agent, 2, "Sentinel: recurring failure",
      `Sentinel: incident ${reg.id}: the same failure ${n}x in ${s.recurrenceHours} h`,
      `Incident ${reg.id}: "${fr.subject || "(no subject)"}" failed the same way ${n} times in ${s.recurrenceHours} h. Failure line (digits masked): ${fr.line}`)) { out.recurrences++; break; }
  }

  // 2. results without a row: one aggregated wake, then one owner notice, per registry per hour
  const pend = c.db.prepare("SELECT req, line_ms, evidence, stage FROM steward_pending WHERE key = ? AND kind = 'row' ORDER BY line_ms LIMIT ?").all(key, PENDING_MAX) as
    Array<{ req: string; line_ms: number; evidence: string; stage: number }>;
  if (pend.length) {
    const t = await c.reader.probe({ path: reg.timeline, roots: c.roots, tail: 1024 * 1024 });
    if (t.ok) {
      const have = tokens(t.text ?? "");
      const wake: string[] = [], owner: string[] = [];
      tx(c.db, () => {
        for (const pr of pend) {
          let ev: string[] = [];
          try { ev = JSON.parse(pr.evidence); } catch { ev = [pr.req]; }
          if (ev.some((x) => have.has(x))) { c.db.prepare("DELETE FROM steward_pending WHERE key = ? AND req = ? AND kind = 'row'").run(key, pr.req); continue; }
          const age = now - pr.line_ms;
          if (pr.stage === 0 && age >= s.rowMin * MIN) wake.push(pr.req);
          else if (pr.stage === 1 && age >= s.ownerMin * MIN) owner.push(pr.req);
        }
      });
      if (wake.length && c.enqueueWake(`steward:row:${key}:${hourB}`, reg.lead_agent, rowPrompt(reg.id, wake, s.rowMin, reg.timeline, s.resume), "steward", 2)) {
        out.rowWakes++;
        tx(c.db, () => { for (const q of wake) c.db.prepare("UPDATE steward_pending SET stage = 1 WHERE key = ? AND req = ? AND kind = 'row'").run(key, q); });
      }
      if (owner.length && c.notifyOwner(`steward:rowowner:${key}:${hourB}`, reg.lead_agent, 2, "Sentinel: results not recorded",
        `Sentinel: incident ${reg.id}: ${owner.length} runner result(s) have no timeline row after ${s.ownerMin} min`,
        `Incident ${reg.id}: results ${list(owner)} are not in ${reg.timeline} after ${s.ownerMin} min; the lead was woken at ${s.rowMin} min.`)) {
        out.ownerNotices++;
        tx(c.db, () => { for (const q of owner) c.db.prepare("UPDATE steward_pending SET stage = 2 WHERE key = ? AND req = ? AND kind = 'row'").run(key, q); });
      }
    }
  }

  // 3. runbook older than the earliest unverified state change
  if (first) {
    const age = now - first;
    if (age >= s.verifyMin * MIN && c.enqueueWake(`steward:verify:${key}:${first}`, reg.lead_agent, verifyPrompt(reg.id, first, reg.runbook_verified_ms, s.resume), "steward", 2)) out.verifyWakes++;
    if (age >= 2 * s.verifyMin * MIN && c.notifyOwner(`steward:verifyowner:${key}:${first}`, reg.lead_agent, 2, "Sentinel: runbook not re-verified",
      `Sentinel: incident ${reg.id}: runbook not re-verified ${2 * s.verifyMin} min after a state change`,
      `Incident ${reg.id}: a state change at ${iso(first)} is newer than the runbook's last verification (${reg.runbook_verified_ms ? iso(reg.runbook_verified_ms) : "never"}).`)) out.ownerNotices++;
  }

  // 6. open requests that no expectation of the lead (any state, last 24 h) names as a whole token
  const opens = c.db.prepare("SELECT req, line_ms FROM steward_pending WHERE key = ? AND kind = 'open' AND line_ms <= ? ORDER BY line_ms LIMIT ?")
    .all(key, now - s.watchdogMin * MIN, PENDING_MAX) as Array<{ req: string; line_ms: number }>;
  if (opens.length) {
    const named = new Set<string>();
    for (const a of c.db.prepare("SELECT check_json, fail_json FROM expectations WHERE owner = ? AND updated_ms > ? ORDER BY updated_ms DESC LIMIT 500").all(reg.lead_agent, now - DAY) as Array<{ check_json: string; fail_json: string | null }>) {
      for (const j of [a.check_json, a.fail_json]) {
        try { const ck = j ? JSON.parse(j) : null; for (const k of ["contains", "line_prefix"]) if (typeof ck?.[k] === "string") for (const t of tokens(ck[k])) named.add(t); } catch { /* not JSON */ }
      }
    }
    const unwatched = opens.filter((o) => !named.has(o.req)).map((o) => o.req);
    if (unwatched.length && c.enqueueWake(`steward:wd:${key}:${hourB}`, reg.lead_agent, watchdogPrompt(reg.id, unwatched, reg.log), "steward", 2)) out.watchdogWakes++;
  }
}

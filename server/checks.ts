// Declarative checks. No shell, no network, no regex from agents: plain substring or line-prefix
// matching (linear time). File I/O goes through a Reader (a worker thread with a deadline, see reader.ts), which only
// reads regular files on an allow-listed local filesystem, on the same device as their root.
import { resolve, sep } from "node:path";
import { oneLine } from "./text.ts";
import type { Reader } from "./reader.ts";

export const AGENT_STATUSES = ["idle", "running", "error", "closed", "archived", "gone"] as const;
export type AgentStatusName = (typeof AGENT_STATUSES)[number];

type Match = { contains?: string; line_prefix?: string };
export type Check =
  | { type: "file_exists"; path: string }
  | { type: "file_updated"; path: string }
  | ({ type: "file_matches"; path: string } & Match)
  | ({ type: "log_line"; path: string } & Match)
  | { type: "agent_status"; agent: string; status: AgentStatusName[] };

export type CheckState = { logOffset?: number; logIno?: number };

export const TAIL_MAX = 256 * 1024;      // file_matches reads the last 256 KB
export const LOG_STEP_MAX = 1024 * 1024; // log_line advances at most 1 MB per tick and catches up over later ticks
const AGENT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

const inside = (p: string, root: string) => p === root || p.startsWith(root.endsWith(sep) ? root : root + sep);

/** Lexical check at arm time: absolute, normalised, under a root. The worker re-checks real paths on every read. */
export function checkPath(p: unknown, roots: string[]): { ok: true; path: string } | { ok: false; reason: string } {
  if (typeof p !== "string" || !p.startsWith("/") || p.length > 512 || p.includes("\0")) return { ok: false, reason: "path must be an absolute path (max 512 chars)" };
  if (p.split("/").includes("..")) return { ok: false, reason: "path may not contain .." };
  const n = resolve(p);
  if (!roots.some((r) => inside(n, resolve(r)))) return { ok: false, reason: `path is outside the allowed roots (${roots.join(", ")})` };
  return { ok: true, path: n };
}

function checkNeedle(r: Record<string, unknown>): { ok: true; m: Match } | { ok: false; reason: string } {
  const has = (k: string) => r[k] !== undefined;
  if (has("contains") === has("line_prefix")) return { ok: false, reason: "give exactly one of contains or line_prefix (plain text, not a regex)" };
  const k = has("contains") ? "contains" : "line_prefix";
  const v = r[k];
  if (typeof v !== "string" || v.length < 1 || v.length > 200 || /[\r\n\0]/.test(v)) return { ok: false, reason: `${k}: 1..200 characters on one line` };
  return { ok: true, m: { [k]: v } };
}

export function validateCheck(raw: unknown, roots: string[]): { ok: true; check: Check } | { ok: false; reason: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, reason: "check must be an object with a type" };
  const r = raw as Record<string, unknown>;
  const allowedKeys: Record<string, string[]> = {
    file_exists: ["type", "path"], file_updated: ["type", "path"],
    file_matches: ["type", "path", "contains", "line_prefix"], log_line: ["type", "path", "contains", "line_prefix"],
    agent_status: ["type", "agent", "status"],
  };
  const t = String(r.type ?? "");
  const keys = allowedKeys[t];
  if (!keys) return { ok: false, reason: `unknown check type "${oneLine(t, 30)}"; use file_exists, file_updated, file_matches, log_line or agent_status` };
  const extra = Object.keys(r).filter((k) => !keys.includes(k));
  if (extra.length) return { ok: false, reason: `unknown field(s) for ${t}: ${extra.slice(0, 5).join(", ")}` };
  if (t === "agent_status") {
    if (typeof r.agent !== "string" || !AGENT_ID_RE.test(r.agent)) return { ok: false, reason: "agent must be an agent id" };
    const st = Array.isArray(r.status) ? r.status : [r.status];
    if (!st.length || !st.every((s) => (AGENT_STATUSES as readonly unknown[]).includes(s))) return { ok: false, reason: `status must be one or more of ${AGENT_STATUSES.join(", ")}` };
    return { ok: true, check: { type: "agent_status", agent: r.agent, status: [...new Set(st as AgentStatusName[])] } };
  }
  const p = checkPath(r.path, roots);
  if (!p.ok) return p;
  if (t === "file_exists" || t === "file_updated") return { ok: true, check: { type: t, path: p.path } };
  const n = checkNeedle(r);
  if (!n.ok) return n;
  return { ok: true, check: { type: t as "file_matches" | "log_line", path: p.path, ...n.m } };
}

export function lineMatches(line: string, m: Match): boolean {
  return m.contains !== undefined ? line.includes(m.contains) : m.line_prefix !== undefined && line.startsWith(m.line_prefix);
}

/** State taken when the expectation is armed: a log_line check only looks at lines written after this. */
export async function initState(c: Check, roots: string[], reader: Reader): Promise<CheckState> {
  if (c.type !== "log_line") return {};
  const r = await reader.probe({ path: c.path, roots });
  return r.ok ? { logOffset: r.size, logIno: r.ino } : { logOffset: 0 };
}

export interface EvalCtx {
  roots: string[];
  createdMs: number;
  reader: Reader;
  /** Bytes this tick may still read across all checks. */
  budget: { bytes: number };
  /** Agent statuses from this tick's agent list; null when the daemon API is not ready. */
  agentStatus: ((id: string) => AgentStatusName) | null;
}
export interface EvalResult { met: boolean | null; observed: string; state: CheckState }

const NOT_READ: Record<string, string> = {
  outside: "path resolves outside the allowed roots; not read",
  not_regular: "not a regular file (symlink, FIFO, device or directory); not read",
  foreign_fs: "file is on another mount or a filesystem that is not allow-listed (FUSE?); not read",
  timeout: "read timed out; path quarantined until the plugin restarts",
  quarantined: "path quarantined after a read timeout",
  disabled: "file checks disabled after repeated stuck reads; the owner was told",
  missing_root: "the allowed root does not exist",
};

/** met: true / false, or null when it cannot be decided now (not readable safely, API not ready, budget spent). */
export async function evaluate(c: Check, state: CheckState, ctx: EvalCtx): Promise<EvalResult> {
  if (c.type === "agent_status") {
    if (!ctx.agentStatus) return { met: null, observed: "agent status unknown (daemon API not ready)", state };
    const s = ctx.agentStatus(c.agent);
    return { met: c.status.includes(s), observed: `agent ${c.agent} is ${s}`, state };
  }
  const bad = (reason: string, detail?: string): EvalResult =>
    reason === "missing" ? { met: false, observed: "file does not exist", state } : { met: null, observed: NOT_READ[reason] ?? `not read (${reason}${detail ? ` ${oneLine(detail, 40)}` : ""})`, state };
  if (c.type === "file_exists" || c.type === "file_updated") {
    const r = await ctx.reader.probe({ path: c.path, roots: ctx.roots });
    if (!r.ok) return bad(r.reason, r.detail);
    if (c.type === "file_exists") return { met: true, observed: `file exists (${r.size} bytes)`, state };
    const met = r.mtimeMs > ctx.createdMs;
    return { met, observed: met ? `file updated at ${new Date(r.mtimeMs).toISOString()}` : "file not updated since the expectation was set", state };
  }
  if (ctx.budget.bytes <= 0) return { met: null, observed: "read budget for this tick spent; checked next tick", state };
  if (c.type === "file_matches") {
    const r = await ctx.reader.probe({ path: c.path, roots: ctx.roots, tail: Math.min(TAIL_MAX, ctx.budget.bytes) });
    if (!r.ok) return bad(r.reason, r.detail);
    ctx.budget.bytes -= r.read ?? 0;
    const text = r.text ?? "";
    const hit = text.split("\n").find((l) => lineMatches(l, c));
    if (hit !== undefined) return { met: true, observed: `matched: ${oneLine(hit, 160)}`, state };
    const last = text.trimEnd().split("\n").pop() ?? "";
    return { met: false, observed: `no match; last line: ${oneLine(last, 160)}`, state };
  }
  // log_line: from the stored offset, at most 1 MB per tick; whole lines only; restart at 0 after rotation.
  const r = await ctx.reader.probe({ path: c.path, roots: ctx.roots, start: state.logOffset ?? 0, len: Math.min(LOG_STEP_MAX, ctx.budget.bytes), ino: state.logIno });
  if (!r.ok) return bad(r.reason, r.detail);
  ctx.budget.bytes -= r.read ?? 0;
  const chunk = r.text ?? "";
  const start = r.start ?? 0;
  const nl = chunk.lastIndexOf("\n");
  let consumed: number;
  let complete: string;
  if (nl >= 0) { complete = chunk.slice(0, nl); consumed = Buffer.byteLength(complete) + 1; }
  else if ((r.read ?? 0) >= LOG_STEP_MAX) { complete = chunk; consumed = r.read ?? 0; } // one giant line: do not get stuck
  else { complete = ""; consumed = 0; }
  const next: CheckState = { logOffset: start + consumed, logIno: r.ino };
  for (const line of complete.split("\n")) {
    if (line && lineMatches(line, c)) return { met: true, observed: `log line: ${oneLine(line, 160)}`, state: next };
  }
  const behind = r.size - (next.logOffset ?? 0);
  return { met: false, observed: behind > 0 ? `no matching log line yet (${behind} bytes still to read)` : "no matching log line yet", state: next };
}

export function describe(c: Check): string {
  const m = (x: Match) => (x.contains !== undefined ? `contains "${oneLine(x.contains, 80)}"` : `a line starts with "${oneLine(x.line_prefix, 80)}"`);
  switch (c.type) {
    case "agent_status": return `agent ${c.agent} status in [${c.status.join(", ")}]`;
    case "file_exists": return `file exists: ${c.path}`;
    case "file_updated": return `file updated after the expectation was set: ${c.path}`;
    case "file_matches": return `file ${c.path}: ${m(c)}`;
    case "log_line": return `a new line in ${c.path}: ${m(c)}`;
  }
}

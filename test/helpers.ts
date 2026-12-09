import { mkdtempSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { openDb, AuditLog } from "../server/store.ts";
import { Sentinel, type Api, type AgentSnap, type AgentLookup, type BgItem, type CreateOpts, type Owner, type RespawnCfg } from "../server/engine.ts";
import { DEFAULTS, type Settings } from "../server/settings.ts";
import { PROBE_SRC, type Reader, type ProbeReq, type ProbeRes } from "../server/reader.ts";

export function tmp(): string { return mkdtempSync(join(tmpdir(), "sentinel-test-")); }

/** The worker's exact probe code, run in-thread (no deadline): unit tests only. */
export function inlineReader(): Reader {
  const handle = new Function("require", PROBE_SRC + "\nreturn handle;")(createRequire(import.meta.url)) as (r: ProbeReq) => ProbeRes;
  return { probe: async (r) => handle(r), close: () => undefined, stuck: 0, disabled: false };
}

export class FakeApi implements Api {
  agents = new Map<string, AgentSnap>();
  sent: Array<{ id: string; text: string }> = [];
  created: CreateOpts[] = [];
  timeline: Array<{ id: string; text: string; level: number }> = [];
  bg = new Map<string, BgItem[]>();
  failSend = new Set<string>();
  lookupError = new Set<string>();
  calls: string[] = [];
  add(a: Partial<AgentSnap> & { id: string }) { this.agents.set(a.id, { status: "idle", title: a.id, provider: "claude", cwd: "/w", labels: {}, pendingPermissions: [], ...a }); return this.agents.get(a.id)!; }
  async listAgents() { this.calls.push("listAgents"); return [...this.agents.values()].filter((a) => !a.archivedAt); }
  async getAgent(id: string): Promise<AgentLookup> {
    this.calls.push("getAgent");
    if (this.lookupError.has(id)) return { kind: "error", error: "timeout" };
    const a = this.agents.get(id);
    return a ? { kind: "found", agent: a } : { kind: "notFound" };
  }
  async send(id: string, text: string) { this.calls.push("send"); if (this.failSend.has(id) || !this.agents.has(id)) throw new Error("send failed"); this.sent.push({ id, text }); const a = this.agents.get(id)!; if (a.status === "closed") a.status = "idle"; }
  async create(o: CreateOpts) { this.calls.push("create"); this.created.push(o); const id = `new${this.created.length}`; this.add({ id, cwd: o.cwd }); return id; }
  async appendTimeline(id: string, data: { text: string; level: number }) { this.calls.push("appendTimeline"); this.timeline.push({ id, ...data }); }
  async listBackground(id: string) { this.calls.push("listBackground"); return this.bg.get(id) ?? []; }
}

export const T0 = Date.parse("2026-12-08T00:00:00Z");
export const MIN = 60_000;

export function world(over: Partial<Settings> = {}, dir = tmp(), boot = "boot1", opts: { startMs?: number; mem?: () => number | null; kernel?: { id: string; ms: number } | null } = {}) {
  const roots = join(dir, "steps");
  mkdirSync(roots, { recursive: true });
  const pushed: Array<{ title: string; push: string; level: number }> = [];
  const db = openDb(join(dir, "data"));
  const s = new Sentinel({ db, audit: new AuditLog(join(dir, "data")), spool: new AuditLog(join(dir, "data"), "notices.jsonl"), sharedDir: join(dir, "data", "shared"), boot, reader: inlineReader(),
    push: async (n) => { pushed.push(n); return true; }, startMs: opts.startMs ?? T0 - 86_400_000, memRatio: opts.mem ?? (() => 0.3), kernel: opts.kernel ?? null });
  s.settings = { ...DEFAULTS, allowedRoots: [roots], ...over };
  return { s, db, dir, roots, pushed };
}

export const CFG: RespawnCfg = { toolPolicy: { preapproved: [] }, systemPrompt: "be careful", mcpServers: null, providerOptions: { sandbox: "read-only" }, labels: { team: "ops", sentinel: "on" }, background: false };
export const owner = (id = "agentA", mode: string | null = "default", cfg: RespawnCfg | null = CFG): Owner => ({ id, cwd: "/w", provider: "claude/opus", mode, cfg, cfgRefusal: cfg ? null : "no record" });

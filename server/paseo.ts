// Adapts the daemon's PaseoApi to the small Api surface the engine uses (only calls present in 0.16.2 and 0.20.1),
// reads the owner's stored record for a faithful respawn, and the self-connect fallback that gives the plugin an
// API after a daemon restart before any hook has fired.
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import type { Api, AgentLookup, AgentSnap, BgItem, CreateOpts, RespawnCfg } from "./engine.ts";
import type { Reader } from "./reader.ts";
import { readSmallOwnerFile } from "./ntfy.ts";

/* eslint-disable @typescript-eslint/no-explicit-any */
type AnyApi = any;

export function adapt(p: AnyApi): Api {
  return {
    async listAgents(): Promise<AgentSnap[]> {
      // Pages of 200 (the protocol maximum), at most 5 pages.
      const all: AgentSnap[] = [];
      let cursor: string | undefined;
      for (let i = 0; i < 5; i++) {
        const r = await p.agents.list({ filter: { includeArchived: false, includeBackground: true }, includeBackground: true, page: { limit: 200, ...(cursor ? { cursor } : {}) } });
        for (const e of r?.entries ?? []) { const a = (e?.agent ?? e) as AgentSnap; if (a && typeof a.id === "string") all.push(a); }
        cursor = r?.pageInfo?.hasMore ? r.pageInfo.nextCursor ?? undefined : undefined;
        if (!cursor) break;
      }
      return all;
    },
    /** fetch_agent answers an unknown id with a null agent; anything thrown is an error, never "gone". */
    async getAgent(id: string): Promise<AgentLookup> {
      try {
        const r = await p.agents.ref(id).refresh();
        return r?.agent ? { kind: "found", agent: r.agent as AgentSnap } : { kind: "notFound" };
      } catch (e) { return { kind: "error", error: String((e as Error)?.message ?? e) }; }
    },
    async send(id: string, text: string) { await p.agents.ref(id).send(text); },
    async create(o: CreateOpts): Promise<string> {
      const c = o.cfg;
      const h = await p.agents.create({
        idempotencyKey: o.idempotencyKey,
        config: {
          provider: o.provider, modeId: o.modeId,
          ...(c.toolPolicy ? { toolPolicy: c.toolPolicy } : {}),
          ...(c.systemPrompt ? { systemPrompt: c.systemPrompt } : {}),
          ...(c.mcpServers ? { mcpServers: c.mcpServers } : {}),
          ...(c.providerOptions ? { options: c.providerOptions } : {}),
        },
        cwd: o.cwd, title: o.title, prompt: o.prompt, labels: o.labels, background: c.background,
      });
      return String(h.id);
    },
    async appendTimeline(id: string, data: { text: string; level: number }) {
      await p.agents.ref(id).timeline.append({ type: "plugin", id: `sentinel-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`, kind: "sentinel-notice", version: 1, data });
    },
    async listBackground(id: string): Promise<BgItem[]> { return (await p.agents.ref(id).backgroundWork.list({ timeout: 5000 })) as BgItem[]; },
  };
}

/** The owner's stored record ($PASEO_HOME/agents/**\/<id>.json, read in the worker) -> what a respawn must copy.
 *  Anything Sentinel cannot copy faithfully is a refusal. */
export async function ownerRespawnCfg(reader: Reader, paseoHome: string, agentId: string): Promise<{ cfg: RespawnCfg | null; refusal: string | null }> {
  const r = await reader.probe({ op: "find", base: join(paseoHome, "agents"), id: agentId });
  if (!r.ok || !r.text) return { cfg: null, refusal: `stored agent record not readable (${r.ok ? "empty" : r.reason})` };
  let rec: any;
  try { rec = JSON.parse(r.text); } catch { return { cfg: null, refusal: "stored agent record is not JSON" }; }
  if (rec?.id !== agentId) return { cfg: null, refusal: "stored agent record id mismatch" };
  if (rec.launchEnv && Object.keys(rec.launchEnv).length) return { cfg: null, refusal: "owner has a launch env, which Sentinel does not copy" };
  const c = rec.config ?? {};
  return {
    cfg: {
      toolPolicy: c.toolPolicy ?? null, systemPrompt: typeof c.systemPrompt === "string" ? c.systemPrompt : null,
      mcpServers: c.mcpServers && typeof c.mcpServers === "object" ? c.mcpServers : null,
      providerOptions: c.providerOptions && typeof c.providerOptions === "object" ? c.providerOptions : null,
      labels: rec.labels && typeof rec.labels === "object" ? rec.labels : {}, background: rec.background === true,
    },
    refusal: null,
  };
}

/** The daemon's identity for restart detection: its pid, its process start time and the kernel boot id, so a
 *  reboot that hands the daemon the same pid still counts as a restart. Falls back to the pid alone. */
export function daemonBootKey(ppid: number, read: (p: string) => string = (p) => readFileSync(p, "utf8")): string {
  let start = "", boot = "";
  try { start = read(`/proc/${ppid}/stat`).split(") ").pop()!.split(" ")[19] ?? ""; } catch { start = ""; }
  try { boot = read("/proc/sys/kernel/random/boot_id").trim().slice(0, 8); } catch { boot = ""; }
  return `daemon-pid:${ppid}${/^\d+$/.test(start) ? `:${start}` : ""}${/^[0-9a-f]{8}$/.test(boot) ? `:${boot}` : ""}`;
}

/** The kernel boot for W6: boot_id and the boot time (btime in /proc/stat, wall clock, seconds). Read once at plugin
 *  start (two small /proc files); null when either is missing or malformed. */
export function kernelBoot(read: (p: string) => string = (p) => readFileSync(p, "utf8")): { id: string; ms: number } | null {
  try {
    const id = read("/proc/sys/kernel/random/boot_id").trim();
    const m = /^btime (\d{9,11})$/m.exec(read("/proc/stat"));
    return /^[0-9a-f-]{36}$/.test(id) && m ? { id, ms: Number(m[1]) * 1000 } : null;
  } catch { return null; }
}

const LOOPBACK = /^(127\.0\.0\.1|localhost|\[::1\]):\d{2,5}$/;

/** Only the daemon's own environment (inherited by the plugin child) or the default; never config.json, which
 *  agents can write. */
export function daemonListen(env = process.env): string | null {
  const listen = (env.PASEO_LISTEN?.trim() || "").split(",")[0].trim() || "127.0.0.1:6767";
  return LOOPBACK.test(listen) ? listen : null;
}

/** Connects to this same daemon over loopback with the daemon user's local credential, using the client library
 *  the daemon ships (resolved from the plugin worker's own location). Returns null when anything is missing. */
export async function selfConnect(paseoHome: string, log: (m: string) => void): Promise<{ api: AnyApi; close(): Promise<void> } | null> {
  try {
    const listen = daemonListen();
    if (!listen) { log("sentinel: self-connect skipped (daemon not on a loopback TCP listener)"); return null; }
    const mod = (process as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule?.("node:module") as typeof import("node:module") | undefined;
    if (!mod || !process.argv[1]) return null;
    const req = mod.createRequire(process.argv[1]);
    const node = req("@getpaseo/client/node");
    const client = req("@getpaseo/client");
    let appVersion = "0.16.2";
    try { appVersion = JSON.parse(readFileSync(join(dirname(req.resolve("@getpaseo/client")), "..", "package.json"), "utf8")).version ?? appVersion; } catch { /* keep default */ }
    const credPath = join(paseoHome, "local-credential");
    const c = node.createHostClient(listen, {
      clientId: `cid_sentinel_${process.pid}`, clientType: "cli", appVersion, reconnect: { enabled: true },
      localCredential: () => readSmallOwnerFile(credPath, 4096).text?.trim() ?? undefined,
    });
    await Promise.race([c.connect(), new Promise((_, rej) => setTimeout(() => rej(new Error("connect timeout")), 15_000))]);
    return { api: client.createPaseoApi(c), close: async () => { try { await c.close(); } catch { /* ignore */ } } };
  } catch (e) {
    log(`sentinel: self-connect failed: ${String((e as Error)?.message ?? e).slice(0, 160)}`);
    return null;
  }
}

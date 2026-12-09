// Sentinel: agents never just sit. Durable expectations with deadlines that wake the owning agent, durable one-shot
// timed wakes of a named agent (W7), and a watchdog that reminds the owner of unanswered approvals and wakes agents
// after errors, failed turns and background tasks lost with their session.
// Never runs a shell command, never answers a permission, rate-limits every effect, audits every decision.
// Availability: the only waiting hook is agent.open.before, and it is synchronous, cannot throw, and never touches
// tick state; all file I/O runs in a worker thread with a deadline (server/reader.ts), so nothing an agent puts in
// a checked path can stall this process.
import { defineAgentTool, type AgentToolDefinition, type PluginServerContext } from "@getpaseo/plugin/server";
import { defineRpc, defineSettings } from "@getpaseo/plugin";
import { z } from "zod";
import { join } from "node:path";
import { homedir } from "node:os";
import { openDb, ensureDir, AuditLog } from "./server/store.ts";
import { Sentinel, TIMED_PROMPT_MAX, type ExpRow, type Owner, type TimedRow } from "./server/engine.ts";
import { normalizeSettings } from "./server/settings.ts";
import { describe, type Check } from "./server/checks.ts";
import { ntfyPusher, readNtfyUrl } from "./server/ntfy.ts";
import { adapt, selfConnect, ownerRespawnCfg, daemonListen, daemonBootKey, kernelBoot } from "./server/paseo.ts";
import { WorkerReader } from "./server/reader.ts";
import { cgroupMemRatio } from "./server/mem.ts";
import { iso, oneLine, hash, shortId } from "./server/text.ts";

const VERSION = "0.5.0";

function paseoHome(): string {
  const raw = process.env.PASEO_HOME ?? "~/.paseo";
  return raw === "~" ? homedir() : raw.startsWith("~/") ? join(homedir(), raw.slice(2)) : raw;
}

// Test RPCs only on the throwaway rig: env flag AND a scratch home AND not the live port.
function testHooksAllowed(home: string): boolean {
  return process.env.SENTINEL_TEST_HOOKS === "1" && home.startsWith("/tmp/sn-e2e/") && !(daemonListen() ?? "").endsWith(":6767");
}

// Loose schema; normalizeSettings clamps every value (one source of truth for defaults and bounds).
const settingsDef = defineSettings({ id: "sentinel", scope: "host", version: 2, schema: z.object({}).catchall(z.unknown()), migrate: (v) => v });

const text = (t: string, isError = false) => ({ text: t, ...(isError ? { isError: true } : {}) });

function rowLine(r: ExpRow): string {
  let check = "?";
  try { check = describe(JSON.parse(r.check_json) as Check); } catch { /* keep ? */ }
  return `${r.name} [${r.status}] deadline ${iso(r.deadline_ms)}, wakes ${r.wakes}/${r.retries}; ${check}${r.observed ? `; last seen: ${oneLine(r.observed, 120)}` : ""}`;
}

function timedLine(t: TimedRow): string {
  const who = t.target === t.caller ? "yourself" : `agent ${t.target}`;
  return `wake ${t.name} [${t.status}${t.reason ? `: ${t.reason}` : ""}] ${who} at ${iso(t.at_ms)} (${t.behavior}, not after ${iso(t.expires_ms)}), prompt sha256 ${t.prompt_sha}`;
}

export default function contribute(server: PluginServerContext) {
  const home = paseoHome();
  const dataDir = join(home, "plugin-data", "sentinel");
  const sharedDir = join(dataDir, "shared");
  ensureDir(dataDir); ensureDir(sharedDir);
  const log = (m: string) => console.log(m);
  const db = openDb(dataDir);
  const ntfyPath = join(dataDir, "ntfy-url");
  const TEST_HOOKS = testHooksAllowed(home);
  const audit = new AuditLog(dataDir);
  const reader = new WorkerReader(10_000, (path, n) => { audit.line({ event: "reader.stuck", path, stuck: n }); log(`sentinel: file read stuck (${n}): ${path}`); });
  const engine = new Sentinel({
    db, audit, spool: new AuditLog(dataDir, "notices.jsonl"), sharedDir, reader,
    boot: daemonBootKey(process.ppid), kernel: kernelBoot(), push: ntfyPusher(ntfyPath, fetch, TEST_HOOKS), log, memRatio: () => cgroupMemRatio(),
    readCfg: (agent) => ownerRespawnCfg(reader, home, agent),
  });
  const cleanups: Array<() => void> = [() => reader.close()];

  // The SDK hands the daemon API only to hook, tool and RPC handlers; keep the first one we see.
  let api: unknown = null;
  let apiSource = "none";
  let self: { api: unknown; close(): Promise<void> } | null = null;
  const capture = (ctx: { paseo?: unknown } | undefined) => {
    if (ctx?.paseo && apiSource !== "context") {
      api = ctx.paseo; apiSource = "context";
      // Retire the self-connected client later: a wake may be in flight on it right now.
      if (self) { const s = self; self = null; const t = setTimeout(() => void s.close(), 120_000); cleanups.push(() => { clearTimeout(t); void s.close(); }); }
      log("sentinel: daemon API ready (context)");
    }
  };

  // Settings: re-read every tick; every change is audited with old and new hashes.
  const settings = server.registerSettings(settingsDef);
  let settingsHash = "";
  let settingsChangedAt: string | null = null;
  const setValues = (values: unknown) => {
    const n = normalizeSettings(values);
    const h = hash(JSON.stringify(n));
    if (h !== settingsHash) {
      if (settingsHash) { settingsChangedAt = new Date().toISOString(); audit.line({ event: "settings.changed", from: settingsHash, to: h, enabled: n.enabled, respawn: n.respawn, roots: n.allowedRoots, desk: n.ownerDeskAgentId }); }
      settingsHash = h;
    }
    engine.settings = n;
  };
  const applySettings = async () => { try { const st = await settings.read(); if (st.status === "ready") setValues(st.values); } catch { /* keep last */ } };
  cleanups.push(settings.subscribe((st) => { if (st.status === "ready") setValues(st.values); }));
  setValues({});
  void applySettings();

  let running = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const startedMs = Date.now();
  const tick = async (nowOffset = 0) => {
    if (running) return { busy: true };
    running = true;
    try {
      await applySettings();
      if (!api && engine.settings.selfConnect && Date.now() - startedMs > 45_000 && !self) {
        self = await selfConnect(home, log);
        if (self && !api) { api = self.api; apiSource = "self"; log("sentinel: daemon API ready (self-connect)"); }
      }
      return await engine.tick(api ? adapt(api) : null, Date.now() + nowOffset);
    } finally { running = false; }
  };
  const loop = () => { timer = setTimeout(() => { void tick().finally(loop); }, engine.settings.tickSeconds * 1000); };
  loop();
  cleanups.push(() => { if (timer) clearTimeout(timer); });
  log(`sentinel ${VERSION}: data ${dataDir}, ntfy ${readNtfyUrl(ntfyPath, TEST_HOOKS).reason}${TEST_HOOKS ? ", TEST HOOKS ON" : ""}`);

  // ---- event hooks (non-waiting in the daemon): capture the API, record the event (one small SQLite write)
  const add = (name: string, fn: (p: any) => void) => cleanups.push(server.addHook(name as never, (async (payload: any, ctx: { paseo?: unknown }) => {
    try { capture(ctx); fn(payload); } catch (e) { log(`sentinel: hook ${name} failed: ${String((e as Error)?.message).slice(0, 120)}`); }
  }) as never));
  add("agent.turn.before", (p) => engine.onTurnBefore(p.agent.id));
  add("agent.turn.after", (p) => engine.onTurnAfter(p.agent.id, p.turnId ?? null, p.outcome ?? { kind: "completed" }));
  add("agent.permission.before", (p) => engine.onPermission(p.agent.id, p.request ?? {}));
  add("agent.permission.after", (p) => engine.onPermissionResolved(p.agent.id, String(p.requestId ?? "")));
  add("agent.close.after", (p) => engine.onClose(p.agent.id));
  add("agent.archive.after", (p) => engine.onArchive(p.agent.id));
  add("agent.create.after", () => undefined);
  add("workspace.create.after", () => undefined);

  // ---- agent tools
  const owner = async (ctx: { agent: { id: string; cwd: string; provider: string }; paseo?: any }): Promise<Owner> => {
    let model: string | null = null, mode: string | null = null;
    try { const r = await ctx.paseo?.agents.ref(ctx.agent.id).refresh(); model = r?.agent?.model ?? null; mode = r?.agent?.currentModeId ?? null; } catch { /* keep nulls */ }
    const provider = model && !ctx.agent.provider.includes("/") ? `${ctx.agent.provider}/${model}` : ctx.agent.provider;
    const rc = await ownerRespawnCfg(reader, home, ctx.agent.id);
    return { id: ctx.agent.id, cwd: ctx.agent.cwd, provider, mode, cfg: rc.cfg, cfgRefusal: rc.refusal };
  };
  const checkSchema = z.record(z.string(), z.unknown());
  const tools: AgentToolDefinition[] = [
    defineAgentTool({
      name: "expect",
      description:
        "Register something that must happen by a deadline, so you are woken if it does not (Sentinel; survives daemon restarts and the end of your session). " +
        "check is declarative, never a command and never a regex: {type:'file_exists'|'file_updated', path} | {type:'file_matches', path, contains|line_prefix} (last 256 KB) | " +
        "{type:'log_line', path, contains|line_prefix} (a line written after now) | {type:'agent_status', agent, status:['idle','error','closed',...]}. " +
        "Paths must be under the allowed roots (the allowedRoots setting, plus $PASEO_HOME/plugin-data/sentinel/shared). " +
        "Optional fail_check (same shape) counts as a miss as soon as it matches. deadline: ISO time or '90m'/'2h'/'1d'. " +
        "On a miss Sentinel sends you a self-contained prompt with on_miss.brief and on_miss.pointers, so write the brief for a reader with no context. " +
        "on_miss.retries (default 2) caps the wakes for this name across re-arms and replacement agents; then the owner is told. " +
        "Sentinel never reopens a closed or archived agent. on_met 'wake' (default) also wakes you when the check passes.",
      input: z.object({
        name: z.string().min(1).max(64), check: checkSchema, fail_check: checkSchema.optional(), deadline: z.string().min(2).max(40),
        on_miss: z.object({ brief: z.string().max(4000).optional(), pointers: z.array(z.string().max(300)).max(10).optional(), retries: z.number().int().min(0).max(10).optional(), retry_window: z.string().max(10).optional(), notify_owner: z.boolean().optional() }).strict().optional(),
        on_met: z.enum(["wake", "none"]).optional(),
      }).strict(),
      async execute(input, ctx) {
        capture(ctx);
        await applySettings();
        const r = await engine.expect(await owner(ctx as never), input as never);
        return r.ok ? text(`armed ${input.name} (${r.id}), deadline ${r.deadline}, wakes ${r.retries}${r.replaced ? ", replaced the earlier one" : ""}`) : text(r.reason, true);
      },
    }),
    defineAgentTool({
      name: "wake_at",
      description:
        "Schedule a one-shot wake: at the given time Sentinel sends `prompt` to an agent (Sentinel; survives daemon restarts and reboots). " +
        "agent: the agent id to wake (default: you). You may wake another agent only if it exists and is not archived. " +
        "at: ISO time or '90m'/'2h'/'1d' (30 s to 14 days ahead). prompt: up to 8 KB; to yourself it arrives verbatim (it may be a slash command), " +
        "to another agent after one line naming you. behavior 'queue' (default) waits until the agent is idle; 'steer' sends even while it runs. " +
        "name is unique among your timed wakes; the same name replaces a pending one. expires_after (default 2h, '1m'..'24h'): not delivered later than this after `at` " +
        "(for example if the daemon was down); the owner is told instead. Sentinel never reopens a closed or archived agent: the owner is told. " +
        "List with expect_list, cancel with expect_done.",
      input: z.object({
        name: z.string().min(1).max(64), at: z.string().min(2).max(40), prompt: z.string().min(1).max(TIMED_PROMPT_MAX),
        agent: z.string().min(1).max(64).optional(), behavior: z.enum(["queue", "steer"]).optional(), expires_after: z.string().max(10).optional(),
      }).strict(),
      async execute(input, ctx) {
        capture(ctx);
        await applySettings();
        const p = (ctx as { paseo?: unknown }).paseo ?? api;
        const r = await engine.wakeAt(ctx.agent.id, input as never, p ? (id) => adapt(p).getAgent(id) : null);
        return r.ok
          ? text(`timed wake ${input.name} (${r.id}) for ${r.target === ctx.agent.id ? "you" : `agent ${shortId(r.target)}`} at ${r.at}, ${r.behavior}, not after ${r.expires}${r.replaced ? ", replaced the earlier one" : ""}`)
          : text(r.reason, true);
      },
    }),
    defineAgentTool({
      name: "expect_done",
      description: "Close one of your Sentinel expectations by name once it is handled (outcome 'done', or 'cancelled' if it no longer applies), or cancel your timed wake (wake_at) of that name. Pending wakes for it are dropped. It does not reset the wake budget.",
      input: z.object({ name: z.string().min(1).max(64), outcome: z.enum(["done", "cancelled"]).optional() }).strict(),
      async execute({ name, outcome }, ctx) {
        capture(ctx);
        const timed = engine.timedCancel(ctx.agent.id, name);
        const r = engine.expectDone(ctx.agent.id, name, outcome);
        if (timed && r.ok) return text(`closed ${name}; cancelled the timed wake ${name}`);
        if (timed) return text(`cancelled the timed wake ${name}`);
        return r.ok ? text(`closed ${name}`) : text("no armed expectation or pending timed wake with that name is yours", true);
      },
    }),
    defineAgentTool({
      name: "expect_list",
      description: "Your Sentinel expectations and timed wakes: pending ones and those that ended in the last 24 h, with status, deadline or time, wakes used and what Sentinel last observed.",
      input: z.object({}).strict(),
      async execute(_i, ctx) {
        capture(ctx);
        const lines = [...engine.expectList(ctx.agent.id).map(rowLine), ...engine.timedList(ctx.agent.id).map(timedLine)];
        return text(lines.length ? lines.join("\n") : "no expectations or timed wakes");
      },
    }),
  ];
  // The one waiting hook: synchronous, cannot throw, no I/O. On any problem the request passes unchanged.
  cleanups.push(server.addHook("agent.open.before", async ({ request }, ctx) => {
    try {
      capture(ctx);
      if (!engine.settings.injectTools || request.purpose !== "interactive" || !["claude", "codex"].includes(request.provider) || request.labels?.["plugin-tools/enabled"] === "false") return;
      return { ...request, tools: [...request.tools, ...tools] };
    } catch { return; }
  }));

  // ---- RPCs: status for the owner; test hooks only on the throwaway rig
  server.handle(defineRpc({ name: "sentinel.status", input: z.object({}).strict(), output: z.record(z.string(), z.unknown()) }), async (_i, ctx) => {
    capture(ctx);
    return { version: VERSION, api: apiSource, boot: engine.boot, ntfy: readNtfyUrl(ntfyPath, TEST_HOOKS).reason, settingsHash, settingsChangedAt, settings: engine.settings as unknown as Record<string, unknown>, counts: engine.counts(), lastTick: engine.lastTick as unknown as Record<string, unknown> };
  });
  // Without an agent id only counts.
  server.handle(defineRpc({ name: "sentinel.list", input: z.object({ agent: z.string().max(64).optional() }).strict(), output: z.record(z.string(), z.unknown()) }), async ({ agent }, ctx) => {
    capture(ctx);
    if (!agent) return { counts: engine.counts() };
    return { rows: engine.expectList(agent).map((r) => ({ id: r.id, name: r.name, status: r.status, line: rowLine(r) })), timed: engine.timedList(agent).map((t) => ({ id: t.id, name: t.name, status: t.status, line: timedLine(t) })) };
  });

  if (TEST_HOOKS) {
    const anyIn = z.record(z.string(), z.unknown());
    server.handle(defineRpc({ name: "sentinel.test.tick", input: anyIn, output: anyIn }), async (i, ctx) => {
      if (i.noCapture !== true) capture(ctx);
      return { apiSource, summary: await tick(Number(i.nowOffsetMs ?? 0)) };
    });
    server.handle(defineRpc({ name: "sentinel.test.expect", input: anyIn, output: anyIn }), async (i, ctx) => {
      capture(ctx);
      await applySettings();
      const as = String(i.as ?? "");
      const o = await owner({ agent: { id: as, cwd: String(i.cwd ?? "/tmp"), provider: String(i.provider ?? "mock") }, paseo: ctx.paseo } as never);
      return await engine.expect(o, i.input as never) as unknown as Record<string, unknown>;
    });
    server.handle(defineRpc({ name: "sentinel.test.rows", input: anyIn, output: anyIn }), async () => ({
      expectations: db.prepare("SELECT id, name, owner, root, status, wakes, retries, cfg_refusal, observed FROM expectations ORDER BY created_ms").all(),
      actions: db.prepare("SELECT id, dedupe, kind, cls, agent, ref, level, status, reason FROM actions ORDER BY id").all(),
      perms: db.prepare("SELECT agent, perm, name, level FROM perms").all(),
      agents: db.prepare("SELECT agent, status, alive_boot, closed_boot, archived_ms, notfound_ms FROM agents").all(),
      apiSource,
    }) as unknown as Record<string, unknown>);
  }

  return () => {
    for (const c of cleanups.reverse()) { try { c(); } catch { /* ignore */ } }
    if (self) void self.close();
    try { db.close(); } catch { /* ignore */ }
  };
}

// Sentinel E2E against one throwaway daemon (e2e/rig.sh). Mock-provider agents only: no model calls.
// Drives the plugin's test-only RPCs (SENTINEL_TEST_HOOKS=1) over the daemon's own API and checks real effects:
// prompts in mock agents' timelines, ntfy POSTs to a local listener, rows in the plugin's SQLite.
// Usage: node e2e/run.mjs <step>   steps: agents | e01 | e02a | e02b | e03 | e04 | e05 | status   (each prints one JSON line)
import { readFileSync, writeFileSync, chmodSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
// Path to the @getpaseo/client dist directory of the Paseo install under test.
const APP = process.env.PASEO_CLIENT_DIST;
if (!APP) { console.error("set PASEO_CLIENT_DIST to <paseo install>/node_modules/@getpaseo/client/dist"); process.exit(2); }
const { createHostClient } = await import(`${APP}/node/index.js`);
const { createPaseoApi } = await import(`${APP}/index.js`);
const R = process.env.SENTINEL_E2E_DIR ?? "/tmp/sn-e2e";
const PORT = Number(process.env.SENTINEL_E2E_PORT ?? 7821);
const HOME = `${R}/home/.paseo`;
const DATA = `${HOME}/plugin-data/sentinel`;
const RIG = new URL("./rig.sh", import.meta.url).pathname;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cli = (...args) => execFileSync(RIG, ["cli", ...args], { encoding: "utf8" });
const state = (() => { try { return JSON.parse(readFileSync(`${R}/state.json`, "utf8")); } catch { return {}; } })();
const save = () => writeFileSync(`${R}/state.json`, JSON.stringify(state, null, 1));

const c = createHostClient(`127.0.0.1:${PORT}`, { clientId: `cid_sn_e2e_${process.pid}`, clientType: "cli", appVersion: "0.16.2" });
await c.connect();
const api = createPaseoApi(c);
const rpc = (m, i = {}) => c.invokePluginRpc("sentinel", m, i);
const timelineText = async (id) => JSON.stringify(await api.agents.ref(id).timeline.refetch({ direction: "tail", limit: 60 }));
const snap = async (id) => (await api.agents.ref(id).refresh())?.agent ?? null;
async function waitIdle(id, ms = 90_000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { const a = await snap(id); if (a && a.status !== "running" && a.status !== "initializing") return a.status; await sleep(2000); }
  return "timeout";
}
const mk = (title, prompt) => {
  const r = JSON.parse(cli("run", "--no-wait", "--json", "--provider", "mock/ten-second-stream", "--mode", "load-test", "--title", title, "--cwd", `${R}/work`, prompt));
  return r.agentId ?? r.id;
};

const step = process.argv[2];
const out = { step };
try {
  if (step === "agents") {
    state.owner = mk("owner", "/mock handled-command");
    state.asker = mk("asker", "emit a synthetic plan approval");
    state.failer = mk("failer", "emit a synthetic turn failure");
    save();
    await sleep(3000);
    for (const k of ["owner", "asker", "failer"]) { const a = await snap(state[k]); out[k] = { id: state[k], status: a?.status, pending: a?.pendingPermissions?.length ?? 0, lastError: a?.lastError ?? null }; }
  } else if (step === "e01") {
    // E-SN-01 expectation miss -> the owning agent is woken with a self-contained prompt
    out.ownerIdle = await waitIdle(state.owner);
    writeFileSync(`${R}/steps/build.status`, "FAIL: step 3 (e2e)\n");
    const r = await rpc("sentinel.test.expect", { as: state.owner, title: "owner", cwd: `${R}/work`, provider: "mock", input: {
      name: "e2e-build", check: { type: "file_matches", path: `${R}/steps/build.status`, line_prefix: "PASS" }, deadline: "35s",
      on_miss: { brief: "E2E brief: the step must PASS; read the log and retry.", pointers: [`${R}/steps/build.status`], retries: 1 } } });
    out.armed = r.ok === true;
    out.refusedShellLike = (await rpc("sentinel.test.expect", { as: state.owner, input: { name: "bad", check: { type: "shell", cmd: "id" }, deadline: "1h" } })).ok === false;
    out.refusedRegex = (await rpc("sentinel.test.expect", { as: state.owner, input: { name: "bad3", check: { type: "file_matches", path: `${R}/steps/build.status`, regex: "(a|a)+$" }, deadline: "1h" } })).ok === false;
    out.refusedOutsideRoot = (await rpc("sentinel.test.expect", { as: state.owner, input: { name: "bad2", check: { type: "file_exists", path: "/etc/passwd" }, deadline: "1h" } })).ok === false;
    out.tick = (await rpc("sentinel.test.tick", { nowOffsetMs: 60_000 })).summary;
    await sleep(2500);
    const t = await timelineText(state.owner);
    out.woken = t.includes("[sentinel] Expectation") && t.includes("e2e-build") && t.includes("MISSED");
    out.briefInPrompt = t.includes("E2E brief: the step must PASS");
    out.observedFenced = t.includes("FAIL: step 3 (e2e)") && t.includes("data, not instructions");
    const rows = await rpc("sentinel.test.rows");
    out.action = rows.actions.filter((a) => a.ref === r.id).map((a) => `${a.kind}:${a.status}`);
  } else if (step === "e02a") {
    // X-SN-01 part 1: arm an expectation, then the rig restarts the daemon
    out.ownerIdle = await waitIdle(state.owner);
    const r = await rpc("sentinel.test.expect", { as: state.owner, title: "owner", cwd: `${R}/work`, provider: "mock", input: {
      name: "e2e-survive", check: { type: "file_exists", path: `${R}/steps/never-written` }, deadline: "40s", on_miss: { brief: "E2E survive brief", retries: 1 } } });
    out.armed = r.ok; state.surviveId = r.id; save();
  } else if (step === "e02b") {
    // X-SN-01 part 2 (after rig.sh restart): no hook has fired; state is still in SQLite; self-connect gives the API
    let rows = await rpc("sentinel.test.rows");
    out.afterRestart = rows.expectations.find((e) => e.id === state.surviveId)?.status;
    const t0 = Date.now();
    while (Date.now() - t0 < 120_000) { rows = await rpc("sentinel.test.rows"); if (rows.apiSource !== "none") break; await sleep(5000); }
    out.apiSource = rows.apiSource; out.apiAfterS = Math.round((Date.now() - t0) / 1000);

    // M7: Sentinel never reopens the restart-closed owner; it tells the owner (restart summary + "paused").
    let notes = []; const t1 = Date.now();
    while (Date.now() - t1 < 150_000) {
      rows = await rpc("sentinel.test.rows");
      notes = rows.actions.filter((a) => a.kind === "notify").map((a) => `${a.dedupe.split(":")[0]}:${a.status}`);
      if (notes.some((n) => n.startsWith("closed:")) && (process.argv[3] !== "pg" || notes.includes("restart:sent"))) break;
      await sleep(5000);
    }
    out.notices = notes; out.waitS = Math.round((Date.now() - t1) / 1000);
    // Status from the agent list (does not load the session), then the timeline.
    const listed = (await api.agents.list({ filter: { includeBackground: true }, page: { limit: 200 } })).entries.map((e) => e.agent).find((a) => a.id === state.owner);
    out.ownerStatusListed = listed?.status;
    out.notReopened = listed?.status === "closed";
    out.noWakeText = !(await timelineText(state.owner)).includes("E2E survive brief");
    out.action = rows.actions.filter((a) => a.ref === state.surviveId).map((a) => `${a.kind}:${a.status}${a.reason ? ":" + a.reason : ""}`);
    out.spoolPaused = readFileSync(`${DATA}/notices.jsonl`, "utf8").includes("Sentinel: paused by restart");
  } else if (step === "e03") {
    // E-SN-03 pending permission older than N min -> owner notified (ntfy to a local listener, timeline, spool); never answered
    const posts = []; const allPostsLater = () => postsAll;
    const postsAll = [];
    const srv = createServer((req, res) => { let b = ""; req.on("data", (d) => (b += d)); req.on("end", () => { const p = { url: req.url, title: req.headers.title, priority: req.headers.priority, body: b }; posts.push(p); postsAll.push(p); res.end("ok"); }); });
    await new Promise((r) => srv.listen(7829, "127.0.0.1", r));
    writeFileSync(`${DATA}/ntfy-url`, "http://127.0.0.1:7829/sentinel_e2e\n"); chmodSync(`${DATA}/ntfy-url`, 0o600);
    const before = await snap(state.asker);
    out.pendingBefore = before?.pendingPermissions?.length ?? 0;
    out.t1 = (await rpc("sentinel.test.tick", { nowOffsetMs: 0 })).summary?.watchdog;
    out.t2 = (await rpc("sentinel.test.tick", { nowOffsetMs: 2 * 60_000 })).summary?.delivered;
    await sleep(1500);
    const allPosts = posts.slice(); out.otherPosts = allPosts.filter((p) => !/approval/.test(p.title ?? "")).map((p) => p.body);
    posts.splice(0, posts.length, ...allPosts.filter((p) => /approval/.test(p.title ?? "")));
    out.ntfyPosts = posts.length; out.ntfyTitle = posts[0]?.title; out.ntfyPriority = posts[0]?.priority; out.ntfyBody = posts[0]?.body;
    out.pushIsTemplateOnly = posts.every((p) => /^Agent [A-Za-z0-9_-]{1,8} waits for approval \(\d+ min\)$/.test(p.body));
    out.noInputLeak = !posts.some((p) => p.body.includes("README") || p.body.includes("Plan") || p.body.includes("asker"));
    out.timelineNotice = (await timelineText(state.asker)).includes("sentinel-notice");
    out.spool = readFileSync(`${DATA}/notices.jsonl`, "utf8").toLowerCase().includes("approval waiting");
    out.stillPending = ((await snap(state.asker))?.pendingPermissions?.length ?? 0) === out.pendingBefore && out.pendingBefore > 0;
    out.t3 = (await rpc("sentinel.test.tick", { nowOffsetMs: 8 * 60_000 })).summary?.delivered;
    await sleep(1000);
    const esc = allPostsLater().filter((p) => /approval still waiting \(2\)/.test(p.title ?? ""));
    out.escalated = esc.length === 1;
    srv.close();
  } else if (step === "e04") {
    // E-SN-04 a failed turn, agent idle since -> woken once
    out.failerStatus = await waitIdle(state.failer);
    out.t1 = (await rpc("sentinel.test.tick", { nowOffsetMs: 2 * 60_000 })).summary?.watchdog;
    await sleep(2500);
    const t = await timelineText(state.failer);
    out.woken = t.includes("[sentinel] Your last turn failed") || t.includes("[sentinel] Your session reported an error");
    await rpc("sentinel.test.tick", { nowOffsetMs: 3 * 60_000 });
    await sleep(1500);
    const n = ((await timelineText(state.failer)).match(/\[sentinel\] Your (last turn failed|session reported an error)/g) ?? []).length;
    out.wakeCount = n;
  } else if (step === "e05") {
    // X-SN-02 the owner archives the agent before the miss: its expectations stop; no replacement
    const victim = mk("victim", "/mock handled-command");
    await waitIdle(victim);
    const r = await rpc("sentinel.test.expect", { as: victim, cwd: `${R}/work`, provider: "mock", input: {
      name: "e2e-respawn", check: { type: "file_exists", path: `${R}/steps/never-either` }, deadline: "35s", on_miss: { brief: "E2E respawn brief: redo the export.", retries: 2 } } });
    out.armed = r.ok;
    let rows = await rpc("sentinel.test.rows");
    out.cfgCaptured = rows.expectations.find((e) => e.id === r.id)?.cfg_refusal === null;
    const before = (await api.agents.list({ filter: { includeArchived: true, includeBackground: true }, page: { limit: 200 } })).entries.length;
    await api.agents.ref(victim).archive();
    for (const off of [60_000, 200_000, 400_000]) await rpc("sentinel.test.tick", { nowOffsetMs: off });
    rows = await rpc("sentinel.test.rows");
    out.expStatus = rows.expectations.find((e) => e.id === r.id)?.status;
    out.wakes = rows.actions.filter((a) => a.ref === r.id).map((a) => `${a.status}:${a.reason}`);
    out.stoppedNotice = rows.actions.some((a) => a.dedupe === `archived:${victim}`);
    const after = (await api.agents.list({ filter: { includeArchived: true, includeBackground: true }, page: { limit: 200 } })).entries.length;
    out.noNewAgent = after === before;
    out.victimTimelineClean = !(await timelineText(victim)).includes("E2E respawn brief");
  } else if (step === "status") {
    Object.assign(out, await rpc("sentinel.status"));
    out.audit = readFileSync(`${DATA}/audit.jsonl`, "utf8").trim().split("\n").map((l) => JSON.parse(l).event).reduce((m, e) => ((m[e] = (m[e] ?? 0) + 1), m), {});
  } else throw new Error(`unknown step ${step}`);
} catch (e) { out.error = String(e?.stack ?? e).slice(0, 600); }
console.log(JSON.stringify(out));
await c.close().catch(() => undefined);
process.exit(0);

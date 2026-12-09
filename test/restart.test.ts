// W6b: resume the steward lead after a daemon restart that a runner release step requested; W5 after any other.
// Also: exactly one resume per daemon boot and lead close (W5, W6 and W6b together; a send that failed but landed).
import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { FakeApi, world, tmp, MIN, T0 } from "./helpers.ts";
import { restartEvidence, isReleaseStep, req8, RESTART_WINDOW, RESTART_END_GRACE } from "../server/steward.ts";

const RESUME = "/steward resume";
const RESUME_TEXT = "/steward resume INC-1";
const KID = "0a1b2c3d-1111-2222-3333-444455556666";
const KB = T0 - 6 * 3_600_000;                     // kernel boot hours before; the daemon (re)starts at T0
const REQ = "20261208T052541-0123456789abcdef";
const REQ2 = "20261208T040000-fedcba9876543210";
const SHA = "ab".repeat(32);
const ist = (ms: number) => new Date(ms + 330 * MIN).toISOString().replace(/\.\d{3}Z$/, "+05:30");   // the runner's format
/** A release step as the runner logs it: requested, approved, started at `start`; ended at `end` (or still running). */
const stepLines = (start: number, end: number | null, step = "IRswitch", req = REQ, rc = "0", root = "/steps") =>
  `${ist(start - 62_000)} ${req} request run-step ${step} ${SHA} purpose="release switch; the daemon restarts"\n` +
  `${ist(start - 62_000)} ${req} ask run-step ${step} ${SHA.slice(0, 16)} (exclusive heavy) approver_sha256=0123456789abcdef\n` +
  `${ist(start)} ${req} start run-step ${step} ${SHA}\n` +
  (end === null ? "" : `${ist(end)} ${req} end run-step ${step} ${SHA.slice(0, 16)} rc=${rc} output=${root}/${step}.out status=${root}/${step}.status\n`);
// the observed case: start 2:09 before the daemon came back, end 0:42 after it
const realCase = (root: string) => stepLines(T0 - 129_000, T0 + 42_000, "IRswitch", REQ, "0", root);
const rebootLines = (ms: number, req = REQ2) =>
  `${ist(ms - 2 * MIN)} ${req} request reboot purpose="trial boot"\n` +
  `${ist(ms)} ${req} start reboot (only if no step runs)\n` +
  `${ist(ms + 1000)} ${req} end reboot rc=0\n`;

type Opts = { armedMs?: number; startMs?: number; kernel?: { id: string; ms: number } | null; on?: boolean; status?: string; dir?: string; boot?: string };

function restartWorld(o: Opts = {}) {
  const dir = o.dir ?? tmp();
  const w0 = world({}, dir, o.boot ?? "boot2", { startMs: o.startMs ?? T0, kernel: o.kernel === undefined ? { id: KID, ms: KB } : o.kernel });
  const root = w0.roots;
  const log = join(root, "runner.log");
  const tl = join(root, "timeline.md");
  const regPath = join(root, "inc", "steward.json");
  mkdirSync(join(root, "inc"), { recursive: true });
  const reg = { version: 1, id: "INC-1", status: "armed", lead_agent: "lead1", armed_ms: o.armedMs ?? T0 - 3 * 3_600_000, log, log_start: 0, timeline: tl, runbook_verified_ms: null };
  if (!o.dir) {
    writeFileSync(log, "");
    writeFileSync(tl, "| time | event |\n|---|---|\n");
    writeFileSync(regPath, JSON.stringify(reg));
  }
  w0.s.settings = { ...w0.s.settings, stewardRegistries: [{ path: regPath, lead: "lead1" }], stewardResumeCommand: RESUME, stewardResumeAfterTriggeredReboot: o.on ?? true };
  const api = new FakeApi();
  api.add({ id: "lead1", status: o.status ?? "closed" });
  api.add({ id: "other1", status: "closed" });
  api.add({ id: "idle1", status: "idle" });
  return { ...w0, log, tl, regPath, reg, api, dir, root };
}
const audit = (dir: string) => readFileSync(join(dir, "data", "audit.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
const titles = (w: { pushed: Array<{ title: string }> }, re: RegExp) => w.pushed.filter((p) => re.test(p.title)).length;
const resumes = (w: { api: FakeApi }) => w.api.sent.filter((x) => x.text === RESUME_TEXT);
const RESTARTED = `Paseo restarted (requested ${req8(REQ)}); lead lead1 resumed`;

test("W6b-01 a requested release switch restarts the daemon: exactly one resume of the closed lead at the first tick (no post-restart hold), one level-1 notice, audited", async () => {
  const w = restartWorld();
  appendFileSync(w.log, realCase(w.root));
  await w.s.tick(w.api, T0 + MIN);
  assert.deepEqual(w.api.sent, [{ id: "lead1", text: RESUME_TEXT }]);
  const n = w.pushed.filter((p) => p.title === RESTARTED);
  assert.equal(n.length, 1);
  assert.equal(n[0].level, 1);
  assert.equal(titles(w, /incident lead not running|unexpectedly|Box rebooted/), 0, "no W5 alarm, not a reboot");
  const a = audit(w.dir);
  const r = a.filter((e) => e.event === "steward.resume_after_restart");
  assert.deepEqual(r.map((e) => e.phase), ["queued", "sent"]);
  assert.equal(r[0].req, REQ);
  assert.equal(r[0].step, "IRswitch");
  assert.equal(r[0].lead, "lead1");
  assert.equal(r[1].reopened, true);
  assert.ok(a.some((e) => e.event === "action.queued" && e.cls === "resume_restart" && e.ref === REQ));
  assert.equal(a.filter((e) => e.event === "steward.restart_untriggered").length, 0);
});

test("W6b-02 the step may still be running, or have failed, when the daemon is back; IRfast and an IR*back undo count too", async () => {
  for (const [name, lines] of [
    ["still running", (r: string) => stepLines(T0 - 3 * MIN, null, "IRswitch", REQ, "0", r)],
    ["ended rc=1 after the restart", (r: string) => stepLines(T0 - 3 * MIN, T0 + MIN / 2, "IRswitch", REQ, "1", r)],
    ["ended just before the daemon came up", (r: string) => stepLines(T0 - 10 * MIN, T0 - RESTART_END_GRACE + 30_000, "IRswitch", REQ, "0", r)],
    ["IRfast", (r: string) => stepLines(T0 - 2 * MIN, T0 + MIN / 2, "IRfast", REQ, "0", r)],
    ["IR133back", (r: string) => stepLines(T0 - 2 * MIN, T0 + MIN / 2, "IR133back", REQ, "0", r)],
  ] as Array<[string, (r: string) => string]>) {
    const w = restartWorld();
    appendFileSync(w.log, lines(w.root));
    await w.s.tick(w.api, T0 + MIN);
    assert.deepEqual(resumes(w).map((x) => x.id), ["lead1"], name);
    assert.equal(titles(w, /^Paseo restarted/), 1, name);
  }
});

test("W6b-03 no runner line: the W5 notice only (no reopen, no resume notice), recorded as untriggered", async () => {
  const w = restartWorld();
  appendFileSync(w.log, `${ist(T0 - 30 * MIN)} 20261208T050000-1111111111111111 start run-step B2 ${SHA}\n`);
  await w.s.tick(w.api, T0 + MIN);
  await w.s.tick(w.api, T0 + 2 * MIN);
  await w.s.tick(w.api, T0 + 20 * MIN);
  assert.equal(w.api.sent.length, 0);
  assert.equal(w.api.agents.get("lead1")!.status, "closed");
  assert.equal(titles(w, /incident lead not running/), 1);
  assert.equal(titles(w, /Paseo restarted|rebooted/), 0);
  const u = audit(w.dir).filter((e) => e.event === "steward.restart_untriggered");
  assert.equal(u.length, 1, "decided once per daemon boot");
  assert.equal(u[0].why, "no release step line");
});

test("W6b-04 evidence outside the rules is untriggered: before arming, too old, after the daemon came up, ended long before, not a release step, never started", async () => {
  for (const [name, o, lines] of [
    ["start before armed_ms", { armedMs: T0 - 60_000 }, (r: string) => stepLines(T0 - 129_000, T0 + 42_000, "IRswitch", REQ, "0", r)],
    ["start older than the window", {}, (r: string) => stepLines(T0 - RESTART_WINDOW - MIN, null, "IRswitch", REQ, "0", r)],
    ["start after the daemon came up", {}, (r: string) => stepLines(T0 + 20_000, T0 + 40_000, "IRswitch", REQ, "0", r)],
    ["ended over 5 min before the daemon came up", {}, (r: string) => stepLines(T0 - 30 * MIN, T0 - RESTART_END_GRACE - MIN, "IRswitch", REQ, "0", r)],
    ["not a release step", {}, (r: string) => stepLines(T0 - 129_000, T0 + 42_000, "IRfchk", REQ, "0", r)],
    ["requested, never started", {}, () => `${ist(T0 - 3 * MIN)} ${REQ} request run-step IRswitch ${SHA} purpose="x"\n${ist(T0 - 2 * MIN)} ${REQ} refused run-step IRswitch: a step runs\n`],
  ] as Array<[string, Opts, (r: string) => string]>) {
    const w = restartWorld(o);
    appendFileSync(w.log, lines(w.root));
    await w.s.tick(w.api, T0 + MIN);
    await w.s.tick(w.api, T0 + 2 * MIN);
    assert.equal(w.api.sent.length, 0, name);
    assert.equal(titles(w, /incident lead not running/), 1, name);
    assert.equal(titles(w, /Paseo restarted/), 0, name);
    assert.equal(audit(w.dir).filter((e) => e.event === "steward.restart_untriggered").length, 1, name);
  }
});

test("W6b-05 a kernel reboot is still W6 (the first daemon start within 30 min of it), even with a release step in the log", async () => {
  const kb = T0 - 2 * MIN;
  const w = restartWorld({ kernel: { id: KID, ms: kb }, boot: "boot1" });
  appendFileSync(w.log, stepLines(kb - 20 * MIN, kb - 15 * MIN, "IRswitch", REQ, "0", w.root) + rebootLines(kb - 70_000));
  await w.s.tick(w.api, T0 + MIN);
  await w.s.tick(w.api, T0 + 2 * MIN);
  assert.equal(resumes(w).length, 1);
  assert.equal(titles(w, /^Box rebooted \(requested/), 1);
  assert.equal(titles(w, /^Paseo restarted/), 0);
  const a = audit(w.dir);
  assert.ok(a.some((e) => e.event === "action.queued" && e.cls === "resume_reboot" && e.ref === REQ2));
  assert.equal(a.filter((e) => String(e.event).startsWith("steward.") && String(e.event).includes("restart")).length, 0);
});

test("W6b-06 a second daemon start in the same kernel boot (within 30 min of it) goes the W6b way", async () => {
  const kb = T0 - 20 * MIN;
  const w1 = restartWorld({ kernel: { id: KID, ms: kb }, boot: "boot1", startMs: kb + MIN, status: "idle" });
  await w1.s.tick(w1.api, kb + 2 * MIN);                  // first start: lead idle -> W6 records it, W5 resumes
  assert.equal(resumes(w1).length, 1);
  const w = restartWorld({ dir: w1.dir, kernel: { id: KID, ms: kb }, boot: "boot2", startMs: T0 });
  appendFileSync(w.log, realCase(w.root));
  await w.s.tick(w.api, T0 + MIN);
  assert.deepEqual(resumes(w).map((x) => x.id), ["lead1"]);
  assert.equal(titles(w, /^Paseo restarted/), 1);
  assert.equal(titles(w, /rebooted/), 0);
});

test("W6b-07 no duplicate on later ticks, through busy and idle, or from W5 when the close is observed after the resume was queued", async () => {
  const w = restartWorld();
  appendFileSync(w.log, realCase(w.root));
  await w.s.tick(w.api, T0 + MIN);
  w.api.agents.get("lead1")!.status = "running";
  await w.s.tick(w.api, T0 + 2 * MIN);
  w.api.agents.get("lead1")!.status = "idle";
  for (const t of [3, 5, 12, 30, 61]) await w.s.tick(w.api, T0 + t * MIN);
  assert.equal(resumes(w).length, 1);
  assert.equal(titles(w, /^Paseo restarted/), 1);
  assert.equal(titles(w, /incident lead not running/), 0);

  // the resume is held (memory); the lead's close is observed late (its close time changes, so does the W5 dedupe);
  // the lead is idle again before delivery: W5 must not queue a second resume for the same boot and close
  const m = restartWorld();
  appendFileSync(m.log, realCase(m.root));
  m.s.memRatio = () => 0.95;
  await m.s.tick(m.api, T0 + MIN);
  assert.equal(m.api.sent.length, 0);
  m.s.onClose("lead1", T0 + 90_000);
  m.api.agents.get("lead1")!.status = "idle";
  m.s.memRatio = () => 0.3;
  for (const t of [2, 3, 4, 8, 15]) await m.s.tick(m.api, T0 + t * MIN);
  assert.equal(resumes(m).length, 1);
  const q = audit(m.dir).filter((e) => e.event === "action.queued" && String(e.cls).startsWith("resume"));
  assert.deepEqual(q.map((e) => e.cls), ["resume_restart"], "W5 queued nothing next to the W6b resume");

  // a later close by the owner is a new close: the owner reopens it and W5 resumes it once more (W5 as before)
  m.s.onClose("lead1", T0 + 20 * MIN);
  m.api.agents.get("lead1")!.status = "closed";
  await m.s.tick(m.api, T0 + 21 * MIN);
  assert.equal(resumes(m).length, 1, "never reopened by Sentinel");
  m.api.agents.get("lead1")!.status = "idle";
  await m.s.tick(m.api, T0 + 22 * MIN);
  await m.s.tick(m.api, T0 + 23 * MIN);
  assert.equal(resumes(m).length, 2);
});

/** The send reopens the lead and the lead starts its turn, but the call fails ("Daemon client closed"). */
function landsThenFails(w: ReturnType<typeof restartWorld>) {
  const real = w.api.send.bind(w.api);
  let calls = 0;
  w.api.send = async (id: string, text: string) => {
    calls++;
    await real(id, text);
    w.s.onTurnBefore(id, T0 + MIN + 5_000);
    if (calls === 1) throw new Error("Daemon client closed");
  };
}

test("W6b-08 a resume send that fails after it landed is not sent again (W6b and W6); one notice, audited as landed", async () => {
  for (const kind of ["restart", "reboot"] as const) {
    const w = kind === "restart" ? restartWorld() : restartWorld({ kernel: { id: KID, ms: T0 - 2 * MIN }, boot: "boot1" });
    appendFileSync(w.log, kind === "restart" ? realCase(w.root) : rebootLines(T0 - 2 * MIN - 70_000));
    landsThenFails(w);
    await w.s.tick(w.api, T0 + MIN);
    assert.equal(resumes(w).length, 1, kind);
    assert.equal(w.pushed.length, 0, `${kind}: no "resumed" notice for a failed send yet`);
    w.api.agents.get("lead1")!.status = "running";
    await w.s.tick(w.api, T0 + 3 * MIN);
    w.api.agents.get("lead1")!.status = "idle";
    for (const t of [5, 7, 9, 15]) await w.s.tick(w.api, T0 + t * MIN);
    assert.equal(resumes(w).length, 1, `${kind}: exactly one resume`);
    assert.equal(titles(w, kind === "restart" ? /^Paseo restarted/ : /^Box rebooted \(requested/), 1, kind);
    assert.equal(titles(w, /could not wake|incident lead not running/), 0, kind);
    const a = audit(w.dir);
    assert.equal(a.filter((e) => e.event === "wake.send_failed").length, 1, kind);
    assert.equal(a.filter((e) => e.event === "wake.landed").length, 1, kind);
  }
  // a send that really failed (no turn followed) is retried and delivered once
  const f = restartWorld();
  appendFileSync(f.log, realCase(f.root));
  f.api.failSend.add("lead1");
  await f.s.tick(f.api, T0 + MIN);
  f.api.failSend.delete("lead1");
  for (const t of [3, 5, 7]) await f.s.tick(f.api, T0 + t * MIN);
  assert.equal(resumes(f).length, 1);
  assert.equal(titles(f, /^Paseo restarted/), 1);
  assert.equal(audit(f.dir).filter((e) => e.event === "wake.landed").length, 0);
});

test("W6b-09 never another agent: a closed bystander's forged restart resume stays undelivered; a registry naming an unbound lead is ignored", async () => {
  const w = restartWorld();
  appendFileSync(w.log, realCase(w.root));
  w.db.prepare(`INSERT INTO actions (dedupe, kind, cls, prio, agent, source, ref, level, text, status, attempts, created_ms, next_ms, updated_ms)
    VALUES ('w-forged', 'wake', 'resume_restart', 0, 'other1', 'other1', ?, 1, ?, 'pending', 0, ?, ?, ?)`).run(REQ, RESUME_TEXT, T0, T0, T0);
  await w.s.tick(w.api, T0 + MIN);
  await w.s.tick(w.api, T0 + 3 * MIN);
  assert.deepEqual(w.api.sent.map((x) => x.id), ["lead1"]);
  assert.equal(w.api.agents.get("other1")!.status, "closed");
  const v = restartWorld();
  appendFileSync(v.log, realCase(v.root));
  writeFileSync(v.regPath, JSON.stringify({ ...v.reg, lead_agent: "other1" }));
  await v.s.tick(v.api, T0 + MIN);
  assert.equal(v.api.sent.length, 0);
  assert.equal(v.api.agents.get("other1")!.status, "closed");
});

test("W6b-10 off: the setting off, no kernel boot, or no resume command: W5 as before", async () => {
  for (const [name, o, cmd] of [["setting off", { on: false }, RESUME], ["no kernel boot", { kernel: null }, RESUME], ["no resume command", {}, ""]] as Array<[string, Opts, string]>) {
    const w = restartWorld(o);
    w.s.settings = { ...w.s.settings, stewardResumeCommand: cmd };
    appendFileSync(w.log, realCase(w.root));
    await w.s.tick(w.api, T0 + MIN);
    await w.s.tick(w.api, T0 + 2 * MIN);
    assert.equal(w.api.sent.length, 0, name);
    assert.equal(titles(w, /incident lead not running/), 1, name);
    assert.equal(titles(w, /Paseo restarted/), 0, name);
  }
});

test("W6b-11 evidence parsing and release step names", () => {
  for (const n of ["IRswitch", "IRfast", "IRback", "IR133back", "IRgenback"]) assert.ok(isReleaseStep(n), n);
  for (const n of ["IRswitch2", "irswitch", "IRfchk", "IR-back", "IRbackx", "B2", ""]) assert.equal(isReleaseStep(n), false, n);
  const text = realCase("/steps");
  assert.deepEqual(restartEvidence(text, T0, T0 - 3_600_000), { req: REQ, ms: T0 - 129_000, step: "IRswitch" });
  // the latest qualifying start wins
  const two = stepLines(T0 - 40 * MIN, null, "IRfast", REQ2) + text;
  assert.equal((restartEvidence(two, T0, 0) as { req: string }).req, REQ);
  assert.deepEqual(restartEvidence("", T0, 0), { req: null, why: "no release step line" });
  assert.equal((restartEvidence(text, T0, T0) as { why: string }).why, "release step outside the window or before the registry was armed");
  assert.equal((restartEvidence(stepLines(T0 - 30 * MIN, T0 - 20 * MIN), T0, 0) as { why: string }).why, "the release step ended before the restart");
});

// W6: resume the steward lead after a reboot the runner log shows was requested; ask the owner after any other reboot.
import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { FakeApi, world, tmp, MIN, T0 } from "./helpers.ts";
import { rebootEvidence, req8, REBOOT_WINDOW } from "../server/steward.ts";
import { kernelBoot } from "../server/paseo.ts";
import { normalizeSettings } from "../server/settings.ts";

const RESUME = "/steward resume";
const KB = T0 - 2 * MIN;                                   // kernel boot; the daemon comes up at T0
const KID = "0a1b2c3d-1111-2222-3333-444455556666";
const REQ = "20261208T055558-0123456789abcdef";
const ist = (ms: number) => new Date(ms + 330 * MIN).toISOString().replace(/\.\d{3}Z$/, "+05:30");   // the runner's format
const rebootLines = (ms: number, req = REQ, rc = "0") =>
  `${ist(ms - 2 * MIN)} ${req} request reboot purpose="trial boot"\n` +
  `${ist(ms - 2 * MIN)} ${req} ask systemctl reboot approver_sha256=0123456789abcdef\n` +
  `${ist(ms - MIN)} ${req} approver: approved (ABCD)\n` +
  `${ist(ms)} ${req} start reboot (only if no step runs)\n` +
  `${ist(ms + 1000)} ${req} end reboot rc=${rc}\n`;

type Opts = { armedMs?: number; startMs?: number; kernel?: { id: string; ms: number } | null; on?: boolean; status?: string; dir?: string; boot?: string };

function rebootWorld(o: Opts = {}) {
  const dir = o.dir ?? tmp();
  const w0 = world({}, dir, o.boot ?? "boot1", { startMs: o.startMs ?? T0, kernel: o.kernel === undefined ? { id: KID, ms: KB } : o.kernel });
  const root = w0.roots;
  const log = join(root, "runner.log");
  const tl = join(root, "timeline.md");
  const regPath = join(root, "inc", "steward.json");
  mkdirSync(join(root, "inc"), { recursive: true });
  if (!o.dir) {
    writeFileSync(log, "");
    writeFileSync(tl, "| time | event |\n|---|---|\n");
  }
  const reg = { version: 1, id: "INC-1", status: "armed", lead_agent: "lead1", armed_ms: o.armedMs ?? T0 - 3 * 3_600_000, log, log_start: 0, timeline: tl, runbook_verified_ms: null };
  if (!o.dir) writeFileSync(regPath, JSON.stringify(reg));
  w0.s.settings = { ...w0.s.settings, stewardRegistries: [{ path: regPath, lead: "lead1" }], stewardResumeCommand: RESUME, stewardResumeAfterTriggeredReboot: o.on ?? true };
  const api = new FakeApi();
  api.add({ id: "lead1", status: o.status ?? "closed" });
  api.add({ id: "other1", status: "closed" });
  return { ...w0, log, tl, regPath, reg, api, dir };
}
const audit = (dir: string) => readFileSync(join(dir, "data", "audit.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
const titles = (w: { pushed: Array<{ title: string }> }, re: RegExp) => w.pushed.filter((p) => re.test(p.title)).length;

test("W6-01 triggered reboot: exactly one resume of the closed lead, at the first tick (no post-restart hold), one level-1 notice, audited with the request", async () => {
  const w = rebootWorld();
  appendFileSync(w.log, rebootLines(KB - 70_000));
  await w.s.tick(w.api, T0 + MIN);
  assert.deepEqual(w.api.sent, [{ id: "lead1", text: "/steward resume INC-1" }]);
  const n = w.pushed.filter((p) => p.title === `Box rebooted (requested ${req8(REQ)}); lead lead1 resumed`);
  assert.equal(n.length, 1);
  assert.equal(n[0].level, 1);
  assert.equal(req8(REQ), "01234567");
  assert.equal(titles(w, /incident lead not running|unexpectedly/), 0, "no W5 or W6 alarm");
  const a = audit(w.dir).filter((e) => e.event === "steward.resume_after_reboot");
  assert.deepEqual(a.map((e) => e.phase), ["queued", "sent"]);
  assert.equal(a[0].req, REQ);
  assert.equal(a[0].lead, "lead1");
});

test("W6-02 a second tick, a re-closed lead and a later daemon restart in the same kernel boot: no second resume", async () => {
  const w = rebootWorld();
  appendFileSync(w.log, rebootLines(KB - 70_000));
  await w.s.tick(w.api, T0 + MIN);
  await w.s.tick(w.api, T0 + 2 * MIN);
  w.api.agents.get("lead1")!.status = "closed";             // closed again (by the owner) after the resume
  await w.s.tick(w.api, T0 + 3 * MIN);
  await w.s.tick(w.api, T0 + 4 * MIN);
  assert.equal(w.api.sent.length, 1);
  assert.equal(titles(w, /incident lead not running/), 1, "W5 notice for the later close");
  // the daemon restarts 10 min later in the same kernel boot: W5 as before (notice, no reopen)
  const v = rebootWorld({ dir: w.dir, boot: "boot2", startMs: T0 + 10 * MIN });
  await v.s.tick(v.api, T0 + 11 * MIN);
  assert.equal(v.api.sent.length, 0);
  const spool = readFileSync(join(w.dir, "data", "notices.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { title: string });
  assert.equal(spool.filter((n) => n.title === "Sentinel: incident lead not running").length, 2, "one per daemon boot (the push budget may hold the second)");
});

test("W6-03 untriggered reboot: one level-2 owner notice with a fixed title, no reopen, no duplicate W5 notice", async () => {
  const w = rebootWorld();
  appendFileSync(w.log, `${ist(KB - 30 * MIN)} req-0001-aaaaaaaa end run-step X 1a2b3c4d rc=0\n`);
  await w.s.tick(w.api, T0 + MIN);
  await w.s.tick(w.api, T0 + 2 * MIN);
  await w.s.tick(w.api, T0 + 90 * MIN);
  assert.equal(w.api.sent.length, 0);
  const n = w.pushed.filter((p) => p.title === "Box rebooted unexpectedly: start the incident lead");
  assert.equal(n.length, 1);
  assert.equal(n[0].level, 2);
  assert.match(n[0].push, /incident INC-1 lead lead1 is closed: open it and run \/steward resume INC-1/);
  assert.equal(titles(w, /incident lead not running/), 0);
  const spool = readFileSync(join(w.dir, "data", "notices.jsonl"), "utf8");
  assert.match(spool, /lead agent lead1 is closed/);
  assert.ok(audit(w.dir).some((e) => e.event === "steward.reboot_untriggered" && e.why === "no reboot line"));
});

test("W6-04 stale evidence is untriggered: a reboot line older than the window, one from before the registry was armed, a failed reboot", async () => {
  for (const [name, o, lines] of [
    ["older than the window", {}, rebootLines(KB - REBOOT_WINDOW - MIN)],
    ["before armed_ms", { armedMs: KB - 30_000 }, rebootLines(KB - 70_000)],
    ["failed end reboot", {}, rebootLines(KB - 70_000, REQ, "1")],
    ["after the kernel boot", {}, rebootLines(KB + 10 * MIN)],
  ] as Array<[string, Opts, string]>) {
    const w = rebootWorld(o);
    appendFileSync(w.log, lines);
    await w.s.tick(w.api, T0 + MIN);
    assert.equal(w.api.sent.length, 0, name);
    assert.equal(titles(w, /unexpectedly/), 1, name);
  }
});

test("W6-05 a closed registry: nothing (no resume, no notice)", async () => {
  const w = rebootWorld();
  appendFileSync(w.log, rebootLines(KB - 70_000));
  writeFileSync(w.regPath, JSON.stringify({ ...w.reg, status: "closed" }));
  await w.s.tick(w.api, T0 + MIN);
  assert.equal(w.api.sent.length, 0);
  assert.equal(titles(w, /rebooted|incident lead/), 0);
});

test("W6-06 another closed agent is never reopened: its pending wake and even a forged reboot resume stay undelivered", async () => {
  const w = rebootWorld();
  appendFileSync(w.log, rebootLines(KB - 70_000));
  const ins = (dedupe: string, cls: string, text: string) => w.db.prepare(`INSERT INTO actions (dedupe, kind, cls, prio, agent, source, ref, level, text, status, attempts, created_ms, next_ms, updated_ms)
    VALUES (?, 'wake', ?, 0, 'other1', 'other1', NULL, 1, ?, 'pending', 0, ?, ?, ?)`).run(dedupe, cls, text, T0, T0, T0);
  ins("w-other", "watch", "some wake");
  ins("w-forged", "resume_reboot", "/steward resume INC-1");
  await w.s.tick(w.api, T0 + MIN);
  assert.deepEqual(w.api.sent.map((x) => x.id), ["lead1"]);
  assert.equal(w.api.agents.get("other1")!.status, "closed");
  // registry naming another agent than the bound lead: ignored entirely
  const v = rebootWorld();
  appendFileSync(v.log, rebootLines(KB - 70_000));
  writeFileSync(v.regPath, JSON.stringify({ ...v.reg, lead_agent: "other1" }));
  await v.s.tick(v.api, T0 + MIN);
  assert.equal(v.api.sent.length, 0);
});

test("W6-07 off by default, off without a kernel boot, and off for a daemon restart long after the kernel boot: W5 as before", async () => {
  assert.equal(normalizeSettings({}).stewardResumeAfterTriggeredReboot, false);
  assert.equal(normalizeSettings({ stewardResumeAfterTriggeredReboot: true }).stewardResumeAfterTriggeredReboot, true);
  assert.equal(normalizeSettings({ stewardResumeAfterTriggeredReboot: "yes" }).stewardResumeAfterTriggeredReboot, false);
  for (const [name, o] of [["setting off", { on: false }], ["no kernel boot", { kernel: null }], ["daemon restart 2 h after the boot", { startMs: KB + 2 * 3_600_000 }]] as Array<[string, Opts]>) {
    const w = rebootWorld(o);
    appendFileSync(w.log, rebootLines(KB - 70_000));
    const t = (o.startMs ?? T0) + MIN;
    await w.s.tick(w.api, t);
    await w.s.tick(w.api, t + MIN);
    assert.equal(w.api.sent.length, 0, name);
    assert.equal(titles(w, /incident lead not running/), 1, name);
    assert.equal(titles(w, /rebooted/), 0, name);
  }
});

test("W6-08 a lead already idle at the first look gets the ordinary W5 resume (no reopen); memory pressure holds the reboot resume", async () => {
  const w = rebootWorld({ status: "idle" });
  appendFileSync(w.log, rebootLines(KB - 70_000));
  await w.s.tick(w.api, T0 + MIN);
  assert.deepEqual(w.api.sent.map((x) => x.text), ["/steward resume INC-1"]);
  assert.equal(titles(w, /rebooted/), 0);
  w.api.agents.get("lead1")!.status = "closed";
  await w.s.tick(w.api, T0 + 2 * MIN);
  assert.equal(w.api.sent.length, 1, "the decision for this boot is taken: no reopen later");
  const m = rebootWorld();
  appendFileSync(m.log, rebootLines(KB - 70_000));
  m.s.memRatio = () => 0.95;
  await m.s.tick(m.api, T0 + MIN);
  assert.equal(m.api.sent.length, 0);
  m.s.memRatio = () => 0.3;
  await m.s.tick(m.api, T0 + 7 * MIN);
  assert.equal(m.api.sent.length, 1);
});

test("W6-09 evidence parsing on the runner's real line format, and the kernel boot reader", () => {
  const text = rebootLines(KB - 70_000);
  assert.deepEqual(rebootEvidence(text, KB, KB - 3_600_000), { req: REQ, ms: KB - 69_000 });
  assert.equal(rebootEvidence("", KB, 0).req, null);
  assert.equal(rebootEvidence(`${ist(KB - MIN)} ${REQ} refused reboot: a step runs\n`, KB, 0).req, null);
  const read = (p: string) => (p.endsWith("boot_id") ? `${KID}\n` : "cpu  1 2 3\nbtime 1796790492\nprocesses 9\n");
  assert.deepEqual(kernelBoot(read), { id: KID, ms: 1796790492000 });
  assert.equal(kernelBoot(() => { throw new Error("no /proc"); }), null);
  assert.equal(kernelBoot((p) => (p.endsWith("boot_id") ? "junk" : "btime 1796790492\n")), null);
});

// W7: durable one-shot timed wakes of a named agent (wake_at). Synthetic agent ids only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { FakeApi, world, tmp, MIN, T0 } from "./helpers.ts";
import { TIMED_PROMPT_MAX, timedPrompt } from "../server/engine.ts";
import { normalizeSettings } from "../server/settings.ts";

const HOUR = 60 * MIN;
const SECRET = "run the nightly report and mention zebra-7781";
const read = (dir: string, f: string) => { const p = join(dir, "data", f); return existsSync(p) ? readFileSync(p, "utf8") : ""; };
const audit = (dir: string) => read(dir, "audit.jsonl").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
const ev = (dir: string, name: string) => audit(dir).filter((e) => e.event === name);
const status = (w: { db: { prepare: (s: string) => { get: (...a: unknown[]) => unknown } } }, name: string) => (w.db.prepare("SELECT status, reason FROM timed WHERE name = ? ORDER BY created_ms DESC").get(name) as { status: string; reason: string | null } | undefined);
const lookup = (api: FakeApi) => (id: string) => api.getAgent(id);
/** The prompt never leaves the outbox: not in the audit log, the notice spool or a push. */
function noLeak(w: { dir: string; pushed: Array<{ title: string; push: string }> }) {
  assert.ok(!read(w.dir, "audit.jsonl").includes("zebra-7781"), "prompt in audit.jsonl");
  assert.ok(!read(w.dir, "notices.jsonl").includes("zebra-7781"), "prompt in notices.jsonl");
  assert.ok(!w.pushed.some((p) => p.title.includes("zebra-7781") || p.push.includes("zebra-7781")), "prompt in a push");
}

function setup(over = {}, dir = tmp(), boot = "boot1", startMs = T0 - 86_400_000) {
  const w = world(over, dir, boot, { startMs });
  const api = new FakeApi();
  api.add({ id: "callerA" });
  api.add({ id: "targetB" });
  return { ...w, api };
}

test("W7-01 fire on time: a self wake is delivered once, verbatim, at its time; audited with the prompt hash, never the prompt", async () => {
  const w = setup();
  const r = await w.s.wakeAt("callerA", { name: "nightly", at: "10m", prompt: SECRET }, null, T0);
  assert.equal(r.ok, true);
  await w.s.tick(w.api, T0 + 9 * MIN);
  assert.equal(w.api.sent.length, 0);
  assert.equal(status(w, "nightly")!.status, "armed");
  await w.s.tick(w.api, T0 + 10 * MIN + 5_000);
  assert.deepEqual(w.api.sent, [{ id: "callerA", text: SECRET }]);
  for (const t of [11, 12, 30, 90]) await w.s.tick(w.api, T0 + t * MIN);
  assert.equal(w.api.sent.length, 1);
  assert.equal(status(w, "nightly")!.status, "sent");
  const armed = ev(w.dir, "timed.armed")[0];
  assert.equal(armed.caller, "callerA");
  assert.equal(armed.target, "callerA");
  assert.equal(armed.at, "2026-12-08T00:10:00Z");
  assert.match(String(armed.prompt_sha256), /^[0-9a-f]{16}$/);
  assert.equal(ev(w.dir, "timed.sent").length, 1);
  assert.equal(w.pushed.length, 0);
  noLeak(w);
  assert.equal((w.db.prepare("SELECT prompt FROM timed WHERE name = 'nightly'").get() as { prompt: string }).prompt, "", "prompt dropped once sent");
});

test("W7-02 another agent: woken with a header naming the caller; refused when archived, unknown, opted out or not checkable", async () => {
  const w = setup();
  w.api.add({ id: "archivedC", archivedAt: "2026-12-07T00:00:00Z" });
  w.api.add({ id: "optoutD", labels: { sentinel: "off" } });
  const ok = await w.s.wakeAt("callerA", { name: "poke", at: "5m", prompt: SECRET, agent: "targetB" }, lookup(w.api), T0);
  assert.equal(ok.ok, true);
  for (const [agent, re, lk] of [
    ["archivedC", /archived/, lookup(w.api)], ["nobodyE", /no agent/, lookup(w.api)], ["optoutD", /sentinel=off/, lookup(w.api)], ["targetB", /cannot look up/, null],
  ] as const) {
    const r = await w.s.wakeAt("callerA", { name: `x-${agent}`, at: "5m", prompt: "hi", agent }, lk, T0);
    assert.equal(r.ok, false, agent);
    assert.match((r as { reason: string }).reason, re, agent);
  }
  await w.s.tick(w.api, T0 + 6 * MIN);
  assert.equal(w.api.sent.length, 1);
  assert.equal(w.api.sent[0].id, "targetB");
  assert.match(w.api.sent[0].text, /^\[sentinel\] Timed wake "poke" from agent callerA/);
  assert.ok(w.api.sent[0].text.endsWith(SECRET));
  assert.equal(timedPrompt({ name: "n", caller: "a", target: "a", prompt: "/x resume", created_ms: T0, at_ms: T0 }), "/x resume");
  noLeak(w);
});

test("W7-03 survives a daemon restart: persisted in SQLite, delivered by the next boot; no second delivery from either instance", async () => {
  const dir = tmp();
  const w1 = setup({}, dir, "boot1");
  await w1.s.wakeAt("callerA", { name: "later", at: "2h", prompt: SECRET, agent: "targetB" }, lookup(w1.api), T0);
  await w1.s.tick(w1.api, T0 + MIN);
  const w2 = setup({}, dir, "boot2", T0 + 30 * MIN);
  await w2.s.tick(w2.api, T0 + 119 * MIN);
  assert.equal(w2.api.sent.length, 0);
  await w2.s.tick(w2.api, T0 + 2 * HOUR + 30_000);
  assert.equal(w2.api.sent.length, 1);
  assert.equal(w2.api.sent[0].id, "targetB");
  await w1.s.tick(w1.api, T0 + 2 * HOUR + MIN);
  await w2.s.tick(w2.api, T0 + 2 * HOUR + 2 * MIN);
  assert.equal(w1.api.sent.length + w2.api.sent.length, 1);
});

test("W7-04 due while the daemon was down: within the window delivered at the next boot; beyond it one owner notice, nothing sent", async () => {
  // within the default 2 h window
  const dir = tmp();
  const w1 = setup({}, dir, "boot1");
  await w1.s.wakeAt("callerA", { name: "in-grace", at: "30m", prompt: SECRET }, null, T0);
  const w2 = setup({}, dir, "boot2", T0 + 100 * MIN);
  await w2.s.tick(w2.api, T0 + 101 * MIN);
  assert.deepEqual(w2.api.sent, [{ id: "callerA", text: SECRET }]);
  assert.equal(ev(dir, "timed.fired")[0].late_s, 71 * 60);
  assert.equal(w2.pushed.length, 0);

  // beyond the window (default 2 h, and an explicit expires_after)
  for (const [name, exp, back] of [["late", undefined, 30 + 121], ["short", "15m", 30 + 16]] as Array<[string, string | undefined, number]>) {
    const d = tmp();
    const a = setup({}, d, "boot1");
    await a.s.wakeAt("callerA", { name, at: "30m", prompt: SECRET, ...(exp ? { expires_after: exp } : {}) }, null, T0);
    const b = setup({}, d, "boot2", T0 + back * MIN);
    await b.s.tick(b.api, T0 + (back + 1) * MIN);
    await b.s.tick(b.api, T0 + (back + 2) * MIN);
    assert.equal(b.api.sent.length, 0, name);
    assert.equal(status(b, name)!.status, "missed", name);
    const n = b.pushed.filter((p) => /^Timed wake for callerA missed \(due 2026-12-08T00:30:00Z; Sentinel was not running\)$/.test(p.title));
    assert.equal(n.length, 1, name);
    assert.equal(n[0].level, 2);
    assert.equal(ev(d, "timed.missed").length, 1, name);
    noLeak(b);
  }
});

test("W7-05 a closed target: one owner notice, failed, never reopened (closed by the owner)", async () => {
  const w = setup();
  w.api.agents.get("targetB")!.status = "closed";
  await w.s.wakeAt("callerA", { name: "to-closed", at: "5m", prompt: SECRET, agent: "targetB" }, lookup(w.api), T0);
  for (const t of [6, 7, 10, 60]) await w.s.tick(w.api, T0 + t * MIN);
  assert.equal(w.api.sent.length, 0);
  assert.equal(w.api.agents.get("targetB")!.status, "closed");
  const n = w.pushed.filter((p) => p.title === "Timed wake for targetB not delivered: agent closed");
  assert.equal(n.length, 1);
  assert.equal(status(w, "to-closed")!.status, "failed");
  assert.equal(ev(w.dir, "timed.failed")[0].why, "agent_closed");
  noLeak(w);

  // archived at fire time: likewise, never woken
  const a = setup();
  await a.s.wakeAt("callerA", { name: "to-arch", at: "5m", prompt: SECRET, agent: "targetB" }, lookup(a.api), T0);
  a.api.agents.get("targetB")!.archivedAt = "2026-12-08T00:01:00Z";
  await a.s.tick(a.api, T0 + 6 * MIN);
  await a.s.tick(a.api, T0 + 8 * MIN);
  assert.equal(a.api.sent.length, 0);
  assert.equal(a.pushed.filter((p) => p.title === "Timed wake for targetB not delivered: agent archived").length, 1);
});

test("W7-06 a target closed by the daemon restart is never reopened: delivered if the owner reopens it within the window, else the closed notice", async () => {
  for (const reopened of [true, false]) {
    const dir = tmp();
    const w1 = setup({}, dir, "boot1");
    await w1.s.wakeAt("callerA", { name: "after-boot", at: "30m", prompt: SECRET, agent: "targetB" }, lookup(w1.api), T0);
    await w1.s.tick(w1.api, T0 + MIN);                       // targetB seen alive in boot1
    const w2 = setup({}, dir, "boot2", T0 + 20 * MIN);
    w2.api.agents.get("targetB")!.status = "closed";
    await w2.s.tick(w2.api, T0 + 31 * MIN);
    await w2.s.tick(w2.api, T0 + 40 * MIN);
    assert.equal(w2.api.sent.length, 0);
    assert.equal(w2.api.agents.get("targetB")!.status, "closed");
    if (reopened) {
      w2.api.agents.get("targetB")!.status = "idle";
      await w2.s.tick(w2.api, T0 + 50 * MIN);
      assert.equal(w2.api.sent.length, 1);
      assert.equal(status(w2, "after-boot")!.status, "sent");
    } else {
      for (const t of [100, 140, 151, 160]) await w2.s.tick(w2.api, T0 + t * MIN);
      assert.equal(w2.api.sent.length, 0);
      assert.equal(w2.pushed.filter((p) => p.title === "Timed wake for targetB not delivered: agent closed").length, 1);
      assert.equal(status(w2, "after-boot")!.status, "failed");
    }
  }
});

test("W7-07 cancel through expect_done's path: an armed wake, and a fired one still waiting for a busy target", async () => {
  const w = setup();
  await w.s.wakeAt("callerA", { name: "c1", at: "5m", prompt: SECRET }, null, T0);
  assert.equal(w.s.timedCancel("callerA", "c1", T0 + MIN), 1);
  assert.equal(w.s.timedCancel("callerA", "c1", T0 + MIN), 0);
  assert.equal(w.s.timedCancel("targetB", "c1", T0 + MIN), 0, "only the caller cancels");
  await w.s.wakeAt("callerA", { name: "c2", at: "5m", prompt: SECRET, agent: "targetB" }, lookup(w.api), T0);
  w.api.agents.get("targetB")!.status = "running";
  await w.s.tick(w.api, T0 + 6 * MIN);
  assert.equal(status(w, "c2")!.status, "queued");
  assert.equal(w.s.timedCancel("callerA", "c2", T0 + 7 * MIN), 1);
  w.api.agents.get("targetB")!.status = "idle";
  await w.s.tick(w.api, T0 + 8 * MIN);
  await w.s.tick(w.api, T0 + 20 * MIN);
  assert.equal(w.api.sent.length, 0);
  assert.deepEqual(w.s.timedList("callerA", T0 + 20 * MIN).map((t) => [t.name, t.status]).sort(), [["c1", "cancelled"], ["c2", "cancelled"]]);
  assert.equal(ev(w.dir, "timed.cancelled").length, 2);
  noLeak(w);
});

/** The send lands (the target starts its turn), then the call fails. */
function landsThenFails(api: FakeApi, s: { onTurnBefore: (id: string, now?: number) => void }, at: number) {
  const real = api.send.bind(api);
  api.send = async (id: string, text: string) => { await real(id, text); s.onTurnBefore(id, at); throw new Error("Daemon client closed"); };
}

test("W7-08 exactly once: a send that failed after it landed is not repeated, in this boot or the next", async () => {
  const w = setup();
  await w.s.wakeAt("callerA", { name: "once", at: "5m", prompt: SECRET, agent: "targetB" }, lookup(w.api), T0);
  landsThenFails(w.api, w.s, T0 + 5 * MIN + 10_000);
  await w.s.tick(w.api, T0 + 5 * MIN + 5_000);
  assert.equal(w.api.sent.length, 1);
  for (const t of [8, 10, 15, 60]) await w.s.tick(w.api, T0 + t * MIN);
  assert.equal(w.api.sent.length, 1);
  assert.equal(status(w, "once")!.status, "sent");
  assert.equal(status(w, "once")!.reason, "landed_on_failed_send");
  assert.equal(ev(w.dir, "wake.landed").length, 1);
  assert.equal(w.pushed.length, 0);

  // the daemon dies during the send (it landed, the call never returned): the next boot does not send it again
  const dir = tmp();
  const a = setup({}, dir, "boot1");
  await a.s.wakeAt("callerA", { name: "once", at: "5m", prompt: SECRET, agent: "targetB" }, lookup(a.api), T0);
  a.api.send = async (id: string, text: string) => { a.api.sent.push({ id, text }); a.s.onTurnBefore(id, T0 + 5 * MIN + 10_000); await new Promise(() => undefined); };
  void a.s.tick(a.api, T0 + 5 * MIN + 5_000);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(a.api.sent.length, 1);
  const b = setup({}, dir, "boot2", T0 + 7 * MIN);
  await b.s.tick(b.api, T0 + 8 * MIN);
  await b.s.tick(b.api, T0 + 12 * MIN);
  assert.equal(b.api.sent.length, 0);
  assert.equal(status(b, "once")!.status, "sent");

  // a send that really failed (no turn followed) is retried and delivered once
  const f = setup();
  await f.s.wakeAt("callerA", { name: "retry", at: "5m", prompt: SECRET }, null, T0);
  f.api.failSend.add("callerA");
  await f.s.tick(f.api, T0 + 5 * MIN + 5_000);
  f.api.failSend.delete("callerA");
  for (const t of [8, 10, 12]) await f.s.tick(f.api, T0 + t * MIN);
  assert.equal(f.api.sent.length, 1);
  assert.equal(ev(f.dir, "wake.landed").length, 0);
});

test("W7-09 length cap: 8 KB of UTF-8, empty refused; field validation", async () => {
  const w = setup();
  assert.equal(TIMED_PROMPT_MAX, 8192);
  assert.equal((await w.s.wakeAt("callerA", { name: "max", at: "5m", prompt: "a".repeat(8192) }, null, T0)).ok, true);
  const over = await w.s.wakeAt("callerA", { name: "over", at: "5m", prompt: "a".repeat(8193) }, null, T0);
  assert.equal(over.ok, false);
  assert.match((over as { reason: string }).reason, /at most 8192 bytes/);
  assert.equal((await w.s.wakeAt("callerA", { name: "multibyte", at: "5m", prompt: "€".repeat(2731) }, null, T0)).ok, false, "8193 bytes in 2731 chars");
  assert.equal((await w.s.wakeAt("callerA", { name: "empty", at: "5m", prompt: " \n​" }, null, T0)).ok, false);
  for (const [name, input] of [
    ["past", { at: "2026-12-07T00:00:00Z" }], ["soon", { at: "10s" }], ["far", { at: "15d" }], ["bad-at", { at: "tomorrow" }],
    ["bad-behavior", { behavior: "interrupt" }], ["bad-expiry", { expires_after: "2d" }], ["bad-agent", { agent: "../x" }],
  ] as Array<[string, Record<string, string>]>) {
    assert.equal((await w.s.wakeAt("callerA", { name, at: "5m", prompt: "p", ...input } as never, null, T0)).ok, false, name);
  }
  assert.equal((await w.s.wakeAt("callerA", { name: "bad name!", at: "5m", prompt: "p" }, null, T0)).ok, false);
  assert.equal(ev(w.dir, "timed.armed").length, 1);
});

test("W7-10 queue waits for the turn boundary, steer does not; busy past the window: one notice", async () => {
  const w = setup();
  w.api.agents.get("targetB")!.status = "running";
  await w.s.wakeAt("callerA", { name: "q", at: "5m", prompt: "queued one", agent: "targetB" }, lookup(w.api), T0);
  await w.s.wakeAt("callerA", { name: "s", at: "5m", prompt: "steered one", agent: "targetB", behavior: "steer" }, lookup(w.api), T0);
  await w.s.tick(w.api, T0 + 6 * MIN);
  assert.deepEqual(w.api.sent.map((x) => x.text.split("\n\n")[1]), ["steered one"]);
  await w.s.tick(w.api, T0 + 8 * MIN);
  assert.equal(w.api.sent.length, 1);
  w.api.agents.get("targetB")!.status = "idle";
  await w.s.tick(w.api, T0 + 10 * MIN);
  assert.deepEqual(w.api.sent.map((x) => x.text.split("\n\n")[1]), ["steered one", "queued one"]);

  const b = setup();
  b.api.agents.get("targetB")!.status = "running";
  await b.s.wakeAt("callerA", { name: "busy", at: "5m", prompt: SECRET, agent: "targetB", expires_after: "10m" }, lookup(b.api), T0);
  for (let t = 6; t <= 20; t += 2) await b.s.tick(b.api, T0 + t * MIN);
  assert.equal(b.api.sent.length, 0);
  assert.equal(b.pushed.filter((p) => p.title === "Timed wake for targetB not delivered: agent busy").length, 1);
  noLeak(b);
});

test("W7-11 the memory guard and the hourly caps hold a timed wake back; it goes when they allow", async () => {
  const w = setup();
  let mem = 0.95;
  w.s.memRatio = () => mem;
  await w.s.wakeAt("callerA", { name: "mem", at: "5m", prompt: SECRET }, null, T0);
  await w.s.tick(w.api, T0 + 6 * MIN);
  assert.equal(w.api.sent.length, 0);
  assert.equal((w.db.prepare("SELECT reason FROM actions WHERE cls = 'timed'").get() as { reason: string }).reason, "memory_95pct");
  mem = 0.3;
  await w.s.tick(w.api, T0 + 12 * MIN);
  assert.equal(w.api.sent.length, 1);

  const c = setup({ maxTimedWakesPerHour: 1 });
  await c.s.wakeAt("callerA", { name: "one", at: "5m", prompt: "1" }, null, T0);
  await c.s.wakeAt("callerA", { name: "two", at: "5m", prompt: "2", agent: "targetB" }, lookup(c.api), T0);
  await c.s.tick(c.api, T0 + 6 * MIN);
  await c.s.tick(c.api, T0 + 20 * MIN);
  assert.equal(c.api.sent.length, 1);
  await c.s.tick(c.api, T0 + 67 * MIN);
  assert.equal(c.api.sent.length, 2);
  assert.equal(c.pushed.length, 0);

  // per-agent cap (maxWakesPerAgentPerHour) counts expectation and watchdog wakes too
  const p = setup({ maxWakesPerAgentPerHour: 1 });
  p.db.prepare("INSERT INTO rate (ts_ms, kind, agent) VALUES (?, 'wake', 'callerA')").run(T0 + 2 * MIN);
  await p.s.wakeAt("callerA", { name: "capped", at: "5m", prompt: "x" }, null, T0);
  await p.s.tick(p.api, T0 + 6 * MIN);
  assert.equal(p.api.sent.length, 0);
  await p.s.tick(p.api, T0 + 63 * MIN);
  assert.equal(p.api.sent.length, 1);
});

test("W7-12 names are unique per caller: the same name replaces a pending wake, other callers keep theirs; settings clamp", async () => {
  const w = setup();
  await w.s.wakeAt("callerA", { name: "dup", at: "5m", prompt: "old" }, null, T0);
  await w.s.wakeAt("targetB", { name: "dup", at: "5m", prompt: "theirs" }, null, T0);
  const r = await w.s.wakeAt("callerA", { name: "dup", at: "7m", prompt: "new" }, null, T0);
  assert.equal(r.ok && r.replaced, true);
  await w.s.tick(w.api, T0 + 8 * MIN);
  assert.deepEqual(w.api.sent.map((x) => [x.id, x.text]).sort(), [["callerA", "new"], ["targetB", "theirs"]]);
  assert.equal(normalizeSettings({}).timedWakeGraceMinutes, 120);
  assert.equal(normalizeSettings({ timedWakeGraceMinutes: 1 }).timedWakeGraceMinutes, 5);
  assert.equal(normalizeSettings({ maxTimedWakesPerHour: 1000 }).maxTimedWakesPerHour, 100);
});

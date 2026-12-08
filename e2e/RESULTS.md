# Sentinel E2E results (one throwaway Paseo 0.16.2 daemon)

Rig: `e2e/rig.sh` runs one daemon on 127.0.0.1:7821 with a clean env, a scratch `PASEO_HOME`
under the rig directory, no relay, `PASEO_NODE_ENV=development` (mock provider) and `SENTINEL_TEST_HOOKS=1`. The plugin loads from this repo
as a directory plugin. Settings file: `allowedRoots` set to the rig's `steps` directory, `tickSeconds=15`,
`permissionNotifyMinutes=1`, `permissionRepeatMinutes=5`. Driver: `e2e/run.mjs`. Agents are mock-provider sessions
(`mock/ten-second-stream`), so no model calls. Order: `up`, `agents`, `e03`, `e04`, `e01`, `e02a`, `restart`, `e02b`,
`e05`, `status`, `down`.

| ID | What | Result |
|---|---|---|
| E-SN-01 | expectation miss → the owner is woken | PASS: armed; tick +60 s → `missed`, `wake:sent`. The owner's timeline holds the "[sentinel] Expectation ... MISSED" prompt with the brief and the fenced observation (`FAIL: step 3 (e2e)`). A `shell` check and an `/etc/passwd` path were refused at arming |
| X-SN-01 | daemon restart (rig restart) with an armed expectation; no RPC that captures the API, no agent activity | PASS: still `armed` after the restart. The self-connect gave the API 60 s after start. The timer tick (real clock) missed the expectation and sent the wake to the closed owner, whose session reopened; the brief was in its timeline. Action `wake:sent` |
| E-SN-03 | a pending permission (mock "synthetic plan approval") older than N min → owner notified | PASS: tick +2 min → one ntfy POST to a local listener (`Approval waiting: asker`, priority 3), a `sentinel-notice` timeline item, the spool line. Tick +8 min → `Still waiting (2)`. The permission was still pending afterwards (never answered); the plan text was not in any notice |
| E-SN-04 | a mock "synthetic turn failure" (agent in `error`) | PASS: woken exactly once (the error and the failed turn were merged, and the newer turn cancelled the second wake) |
| X-SN-02 | the owner agent is archived before the miss | PASS: `wake:sent:respawned:<id>`. The fresh agent has labels `sentinel/respawn-of`, `sentinel/expectation`, the same cwd and mode (`load-test`) and the brief in its prompt, and it owns the expectation now |

Findings fixed during the run:
1. `agents.list` page limit maximum is 200; Sentinel now pages up to 5 × 200.
2. Settings were applied only on the first tick, so an early `expect` saw the default roots. They are now applied at
   start and before every `expect`.
3. Plugin timeline kinds must be lowercase with dashes (`sentinel.notice` was rejected); it is now `sentinel-notice`.
4. Closing the self-connected client as soon as a hook context arrived cut a wake in flight. The send was delivered
   but reported as failed, which would have produced a duplicate. The self client is now retired 120 s later.

## Re-run after the v0.2.0 safety fixes

Same rig. Settings add `reopenHoldMinutes=1` and `respawn=true`, so the archive case is tested with respawn
switched on.

| ID | Result |
|---|---|
| E-SN-01 | PASS: wake with the brief and the fenced observation. `shell`, `regex` and outside-root checks are refused |
| X-SN-01 | PASS: Paseo fires `agent.close.after` for every agent on a graceful shutdown. Sentinel's plugin cleanup counts the closes of the last 30 s as "closed by restart" (`shutdown.closes: 3`). After the restart: still `armed`, self-connect after 60 s, then `wake:sent:reopened` once the 1-minute post-restart hold had passed |
| E-SN-03 | PASS: ntfy title `Sentinel: approval waiting`, body exactly `Agent 6a4d0f4b waits for approval (2 min)` (no title, tool or command), priority 3. Escalated to `approval still waiting (2)`. Timeline and spool written. The permission was still pending (never answered) |
| E-SN-04 | PASS: the errored agent was reopened (inside the reopen cap) and woken exactly once |
| X-SN-02 | PASS (new behaviour): the owner archived the agent, so the expectation is `cancelled`, there are no wakes, no new agent, and a "stopped" notice is sent. The owner's config was captured at arm time (`cfg_refusal` null) |

## Re-run for v0.2.1 (rig on Paseo 0.16.2)

| ID | Result |
|---|---|
| E-SN-01 | PASS: wake with the brief. `shell`, `regex` and outside-root checks refused |
| E-SN-03 | PASS: approval push `Agent c6e2d676 waits for approval (2 min)` and escalation (2). The errored agent's reopen sent its own owner notice: "Sentinel reopened agent … (it was in error)" |
| E-SN-04 | PASS: woken exactly once |
| X-SN-01a (`rig.sh restart`, SIGTERM to the daemon only; Paseo fires close hooks) | PASS: never reopened. `wake:notified:closed_by_owner`; the owner's status stays `closed`; no wake text |
| X-SN-01b (`rig.sh restart-pg`, the systemd-like process-group SIGTERM; no close hooks reach the plugin) | PASS: `restart:sent` ("N expectation(s) of M agent(s) paused by the daemon restart"; title "Sentinel: paused by restart" in the spool) plus `wake:notified:paused_by_restart`; not reopened |
| X-SN-02 | PASS: archived → `cancelled`, no wake, no new agent, "stopped" notice |

Type check and unit tests against the Paseo 0.20.1 SDK: tsc clean, 36/36 pass. No type break.

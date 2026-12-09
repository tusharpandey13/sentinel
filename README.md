# Sentinel

Sentinel is a plugin for the Paseo agent daemon that keeps coding agents from silently stalling.
It has three parts.

- **Expectations.** An agent registers something that must happen by a deadline ("this status file says PASS within 2 h"). If the deadline passes, Sentinel wakes that agent with a self-contained prompt. Expectations live in SQLite and survive daemon restarts and the end of the agent's session.
- **Timed wakes.** An agent schedules a one-shot prompt for itself or another agent at a time ("at 06:00, wake agent X with this prompt"). Timed wakes live in the same SQLite file and are delivered once, also after a daemon restart or a reboot.
- **Watchdog.** Every tick Sentinel looks at all agents. It reminds the owner of permission prompts that have waited too long, and wakes an agent once after an error, a failed turn, or background tasks that were lost with the session.

Sentinel never answers a permission prompt, never runs a shell command, and rate-limits every action it takes.

## Requirements

- Paseo 0.16.2 or later (unit tests and type checks also pass against the 0.20.1 SDK).
- Linux for the memory guard, which reads cgroup v2 `memory.max`. Without a cgroup memory limit the guard is skipped and everything else works.

## Install

```bash
paseo plugin install git:tusharpandey13/sentinel --ref v0.2.1
```

Or install from a clone:

```bash
git clone https://github.com/tusharpandey13/sentinel.git
paseo plugin install ./sentinel
```

The daemon loads `index.server.ts` directly, so running the plugin needs no build step and no `npm install`.
Check that it is up with `paseo plugin logs sentinel`; its startup line reports the version, the data directory and whether a push channel is configured.

## Agent tools

Sentinel adds four tools to interactive Claude and Codex sessions.
An agent with the label `plugin-tools/enabled=false` does not get them, and the `injectTools` setting turns injection off entirely.

| Tool | What it does |
|---|---|
| `expect` | Arm an expectation: `name`, `check`, `deadline`, and optional `fail_check`, `on_miss` and `on_met`. Re-arming the same name replaces the armed one. |
| `expect_done` | Close an expectation by name with outcome `done` or `cancelled`, or cancel the agent's timed wake of that name. Pending wakes for it are dropped. |
| `expect_list` | List the agent's armed expectations and timed wakes, and those that ended in the last 24 h, with what Sentinel last observed. |
| `wake_at` | Schedule a timed wake: `name`, `at`, `prompt`, and optional `agent`, `behavior` and `expires_after` (see [Timed wakes](#timed-wakes-w7)). |

Checks are declarative. There is no command check and no regex.

| Check | Met when |
|---|---|
| `{type: "file_exists", path}` | the file exists |
| `{type: "file_updated", path}` | the file changes after the expectation is armed |
| `{type: "file_matches", path, contains \| line_prefix}` | the last 256 KB of the file contains the text, or has a line that starts with the prefix |
| `{type: "log_line", path, contains \| line_prefix}` | a line written after arming matches |
| `{type: "agent_status", agent, status: [...]}` | the agent's status is one of the listed ones (for example `idle`, `error`, `closed`) |

A `fail_check` of the same shape counts as a miss as soon as it matches.
`deadline` is an ISO timestamp or a duration such as `90m`, `2h` or `1d`.
`on_miss.brief` and `on_miss.pointers` go into the wake prompt, so write them for a reader with no context.
`on_miss.retries` (default 2) caps the wakes for that name across re-arms and replacement agents; after that the owner is told.
`on_met: "wake"` (the default) also wakes the agent when the check passes.

Example call:

```json
{
  "name": "nightly-build",
  "check": { "type": "file_matches", "path": "/srv/steps/build.status", "line_prefix": "PASS" },
  "fail_check": { "type": "file_matches", "path": "/srv/steps/build.status", "line_prefix": "FAIL" },
  "deadline": "2h",
  "on_miss": { "brief": "The nightly build must PASS. If it failed, read build.log next to the status file and fix it.", "retries": 2 }
}
```

## Timed wakes (W7)

`wake_at` schedules one prompt for one agent at one time.

| Field | Meaning |
|---|---|
| `name` | Unique among the caller's pending timed wakes. The same name replaces a pending wake that has not fired yet. |
| `at` | An ISO timestamp or a duration such as `90m`, `2h` or `1d`; from 30 s to 14 days ahead. |
| `prompt` | Up to 8 KB of UTF-8 text (8192 bytes); control and invisible characters are removed. To the caller itself it arrives verbatim, so it can be a slash command. To another agent it arrives after one line, `[sentinel] Timed wake "<name>" from agent <caller> (...)`. |
| `agent` | The agent to wake; default the caller. Another agent may be named only if Sentinel can look it up now and it is not archived, and not labelled `sentinel=off`. |
| `behavior` | `queue` (default): wait until the agent is idle, never interrupting a turn. `steer`: send even while the agent runs. |
| `expires_after` | `1m` to `24h`, default `timedWakeGraceMinutes` (2 h). A wake not delivered this long after `at` is never delivered late; the owner is told. |

Example call:

```json
{ "name": "morning-check", "agent": "<agent id>", "at": "2026-12-10T06:00:00+05:30", "prompt": "Check last night's build status and report.", "expires_after": "1h" }
```

How delivery works:

- When `at` passes, the next tick moves the wake into the same outbox as other wakes, in one transaction, so a restart never fires it twice. It is delivered alone, never merged with other wakes.
- **Daemon down at `at`:** the next boot delivers it if it is still within `expires_after`. Otherwise the owner gets one level-2 notice, `Timed wake for <id8> missed (due <time>; Sentinel was not running)`, and the wake is marked missed.
- **Closed or archived target:** Sentinel never reopens it. If the owner or a tool closed it, the owner gets one notice, `Timed wake for <id8> not delivered: agent closed` (or `agent archived`), and the wake fails. If the daemon restart closed it, Sentinel waits until the wake expires for someone to reopen the agent. If no one does, the owner gets the same closed notice.
- **Other limits:** an agent in error is reopened only through the reopen gate, as with other wakes (post-restart hold, memory guard, `maxReopensPerHour`). Every timed wake waits while the memory guard is tripped and counts against `maxWakesPerAgentPerHour` and `maxTimedWakesPerHour`. A pending steward resume for the same agent goes first. A wake that cannot be delivered before it expires (agent busy, rate limit, memory guard) produces one owner notice naming the reason.
- **Exactly once:** the start of the first send is recorded before the send. If a send fails, or the daemon dies during it, and the target has started a turn since that send began, the wake counts as delivered (audited `wake.landed`) and is not sent again. A send that really failed is retried twice.
- **Audit and privacy:** every arm, fire, send, failure, miss and cancel is a `timed.*` line in `audit.jsonl` with the caller, the target, the times and the first 16 hex digits of the prompt's SHA-256, never the prompt itself. Owner notices and pushes never carry the prompt. The prompt stays in `state-v2.sqlite` only while the wake may still be sent.

## Configuration

Settings live in `$PASEO_HOME/plugin-settings/sentinel/sentinel.json` and are re-read on every tick.
Every value is clamped to a safe range; unknown or malformed values fall back to the default.

```json
{ "version": 2, "values": { "allowedRoots": ["/srv/steps"], "permissionNotifyMinutes": 10 } }
```

The settings you are most likely to change:

| Setting | Default | Meaning |
|---|---|---|
| `allowedRoots` | `[]` | Absolute directories file checks may read. `$PASEO_HOME/plugin-data/sentinel/shared` is always allowed. |
| `tickSeconds` | `60` | How often Sentinel evaluates (15 to 600). |
| `permissionNotifyMinutes` | `10` | Remind the owner once a permission prompt has waited this long. |
| `permissionRepeatMinutes` | `30` | Escalate a reminder that is still unanswered after this long. |
| `wakeOnError`, `wakeOnFailedTurn`, `wakeOnBackgroundLoss` | `true` | Watchdog wakes, one per distinct event. |
| `optOutLabel` | `sentinel` | An agent labelled `sentinel=off` is never woken and its permission prompts are not reported. |
| `respawn` | `false` | Start a fresh agent with the stored brief when the owner is confirmed gone. |
| `maxReopensPerHour` | `3` | Host-wide cap on wakes that reopen a session, plus respawns. |
| `reopenHoldMinutes` | `10` | No reopens or respawns for this long after a daemon restart. |
| `memoryGuardPercent` | `80` | No reopens or respawns while the daemon's cgroup working set is at or above this share of `memory.max`. |
| `ownerDeskAgentId` | `""` | An agent whose timeline also gets a one-line, fixed-template notice. It is never prompted. |
| `timedWakeGraceMinutes` | `120` | Default `expires_after` of a timed wake (5 to 1440). |
| `maxTimedWakesPerHour` | `20` | Timed wakes delivered per hour, host-wide (1 to 100). |
| `stewardRegistries` | `[]` | Steward registries to follow up (W5, see below): `{ "path": "/abs/registry.json", "lead": "<agent id>" }` each. |
| `stewardResumeCommand` | `""` | Sent, followed by the registry id, to a lead whose hooks died with a daemon restart. Empty: no resume wakes. |
| `stewardResumeAfterTriggeredReboot` | `false` | W6: after a reboot that the registry's log shows was requested, reopen each armed registry's closed lead with the resume command, once per boot; after any other reboot ask the owner to start it; W6b: the same after a daemon restart during a release step (see below). Needs `stewardResumeCommand`. |
| `enabled` | `true` | Master switch. |

The full list, with bounds, is in [`server/settings.ts`](server/settings.ts).

### Push notifications (optional)

Sentinel can push owner notices to an [ntfy](https://ntfy.sh) topic.
The topic URL works as a credential, so it is never read from settings.
Write it to a file instead:

```bash
printf 'https://ntfy.example.com/your-topic\n' > "$PASEO_HOME/plugin-data/sentinel/ntfy-url"
chmod 600 "$PASEO_HOME/plugin-data/sentinel/ntfy-url"
```

The file must be a regular file owned by the daemon user with mode 0600, and the URL must use https.
Pushes carry fixed templates only, such as `Agent 6a4d0f4b waits for approval (2 min)`: never permission titles, commands, file contents or agent titles.

### Steward registries (W5, optional)

An agent that keeps records through session-scoped hooks (an "incident steward" skill, for example) loses those hooks when its session ends. Sentinel can carry the part that must outlive the session. List each registry in `stewardRegistries` as `{ "path": "<absolute path under allowedRoots>", "lead": "<agent id>" }`; W5 is off while the list is empty. The `lead` binding lives in settings, not in the file: a registry whose `lead_agent` differs is ignored, so writing a file never lets anyone wake another agent.

A registry is a JSON file the agent writes:

```json
{ "version": 1, "id": "INC-1", "status": "armed", "lead_agent": "<agent id>", "armed_ms": 1767225600000,
  "log": "/srv/example/runner.log", "log_start": 0, "timeline": "/srv/example/inc/timeline.md",
  "runbook_verified_ms": null, "state_markers": [" end deploy "], "result_verbs": ["end", "refused"], "open_verbs": ["ask", "lease open"],
  "close_verbs": ["lease end", "op end"] }
```

A verb is one word (`end`, matched against the line's verb) or a phrase of up to three words (`lease end`, matched against the verb plus the following word, when the token after that is an id or `key=value`, so `lease end requested ...` is not `lease end`). `result_verbs` end a request and need a timeline row; `close_verbs` only end an open wait; `open_verbs` start one.

The log has one event per line: `<ISO time> <request id> <verb> <payload>`. For each armed registry, Sentinel:

| What | Effect |
|---|---|
| The registry was armed before the daemon started, and the lead is idle | Wakes the lead with exactly `<stewardResumeCommand> <id>` on the first tick that has the daemon API (about a minute after a restart), once per boot. It goes alone and first: the lead's other wakes wait until after it |
| A result line (`result_verbs`) whose request id, `output=` or `status=` file name does not appear in the timeline | Wakes the lead after `stewardRowMinutes`, then tells the owner after `stewardOwnerMinutes` |
| A `state_markers` line newer than `runbook_verified_ms` | Wakes the lead after `stewardVerifyMinutes`, then tells the owner after twice that |
| The lead is closed or gone while the registry is armed | Tells the owner once per boot. It never reopens the lead, except after a requested reboot or daemon restart (W6 and W6b, below) |
| The same subject fails twice with the same `FAIL:`/`REFUSED:` line in its output, within `stewardRecurrenceHours` | Tells the owner |
| An open request (`open_verbs`) that no armed expectation of the lead names | Wakes the lead after `stewardWatchdogMinutes` |

Registry fields are validated (paths: letters, digits and `. _ / -` only, under the allowed roots). Each tick reads at most 256 KB of log and 5 output tails per registry, tracks at most 200 pending items, and sends at most one wake per kind per registry per hour, listing the ids. Lines from before `armed_ms` or more than 5 minutes in the future are ignored.

### Resume after a requested reboot (W6, optional)

A reboot closes every agent, including an incident lead, and W5 only tells the owner. With `stewardResumeAfterTriggeredReboot: true`, Sentinel decides once per kernel boot and armed registry, on the first tick that knows the lead's status:

- It applies only when the daemon came up within 30 minutes of the kernel boot (`btime` and `boot_id` from `/proc`, read once at plugin start). A later daemon restart is handled as in W5.
- **Requested reboot:** the registry's `log` has a `start reboot ...` line, or an `end reboot` line that did not fail (`rc=0` or no `rc`), written at most 15 minutes before the kernel boot (2 minutes after at most, for clock skew) and not before `armed_ms`. A request whose `end reboot` line failed is not evidence. If the lead is closed, Sentinel queues `<stewardResumeCommand> <id>` for exactly the registry's `lead_agent` (the bound lead), audits `steward.resume_after_reboot` with the request id, and delivers it as a reopen: the post-restart hold is skipped, while the memory guard and `maxReopensPerHour` still apply. After it is sent, the owner gets one level-1 notice, `Box rebooted (requested <req8>); lead <id8> resumed`.
- **Any other reboot** (no line, a line outside the window or from before `armed_ms`, the log unreadable): if the lead is closed, one level-2 owner notice, `Box rebooted unexpectedly: start the incident lead`, naming the registry, the lead and the command to run; audited as `steward.reboot_untriggered`. Nothing is reopened.
- A lead that is idle, running or in error at that first look is recorded and handled as in W5; a closed registry is skipped. No other agent is ever reopened, and a second tick or a later daemon restart in the same kernel boot does not repeat the decision.

### Resume after a requested daemon restart (W6b, same setting)

A release step can restart the Paseo daemon without rebooting the kernel, which closes every agent just as a reboot does. With `stewardResumeAfterTriggeredReboot: true` and the kernel boot known, every daemon start that is not the first one within 30 minutes of the kernel boot is decided once per daemon boot and armed registry, on the first tick that knows the lead's status:

- **Requested restart:** the registry's `log` has a `start run-step <step>` line for a release step (`IRswitch`, `IRfast` or `IR<name>back`, the constant `RELEASE_STEPS`), written before the daemon came up, at most 60 minutes before it (a release may back up for most of that first) and not before `armed_ms`. The step may still be running, or end after the daemon is back, with any `rc`; a step whose `end run-step` line is more than 5 minutes older than the daemon start had finished before the restart and is no evidence. If the lead is closed, Sentinel queues `<stewardResumeCommand> <id>` for exactly the bound lead, audits `steward.resume_after_restart` with the request id and the step, and delivers it as W6 does (no post-restart hold; memory guard and reopen cap apply). After it is sent, the owner gets one level-1 notice, `Paseo restarted (requested <req8>); lead <id8> resumed`.
- **Any other restart** (no such line, a line outside the window or from before `armed_ms`, a step that had already ended, the log unreadable): audited as `steward.restart_untriggered` and handled as in W5, which tells the owner to reopen the lead and run the resume command. Nothing is reopened.
- One resume per daemon boot and lead close, whichever of W5, W6 and W6b queues it first: while a resume of this boot is pending, or after it was sent and the lead has not been closed since, W5 queues no other (a close observed only after the resume was queued does not make a second one).
- A resume whose send failed may still have landed (the daemon can take the message and reopen the lead, then the call fails, for example with "Daemon client closed"). Before a retry, Sentinel checks whether the lead started a turn after that send began; if so the resume counts as delivered (audited `wake.landed`, the resume notice is sent) and it is not sent again.

### Inspecting state

The plugin exposes two RPCs: `sentinel.status` (version, settings, counts, last tick, push channel state) and `sentinel.list` (counts, or one agent's expectations when called with `{agent}`).
`sentinel.list` with `{agent}` also returns that agent's timed wakes (without the prompt).
Its state is in `$PASEO_HOME/plugin-data/sentinel/`: `state-v2.sqlite`, an `audit.jsonl` decision log and a `notices.jsonl` spool, all mode 0600.

## Safety model

Sentinel runs inside the daemon with the daemon user's rights, like every Paseo plugin. These are the rules it holds itself to:

- It never answers a permission prompt and never runs a shell command.
- It never reopens an agent that was closed or archived (timed wakes included), with one opt-in exception: W6 and W6b reopen a steward registry's bound lead once after a reboot or daemon restart that the registry's log shows was requested. An archived owner's expectations are cancelled.
- Respawn is off by default. When it is on, an owner must be confirmed gone twice, two minutes apart; the replacement copies the owner's provider, mode (plan or default only), tool policy and labels, or Sentinel refuses and tells the owner.
- Wake budgets belong to the agent lineage and the expectation name, so re-arming or a replacement agent never resets them.
- Reopens and respawns are capped per hour and per day, held back after a daemon restart, and paused under memory pressure.
- Agent-written text (titles, errors, file excerpts) is fenced and redacted in prompts and never leaves the host in a push.
- File checks read regular files only, under an allowed root, on the same device, never through a symlink, FIFO, FUSE mount or `/proc`. All reads run in a worker thread with a deadline and per-tick byte limits, so a hostile path cannot stall the daemon.
- Every decision is a SQLite row before it is an action, and is written to the audit log.

## Limitations

- Tools are injected only into interactive `claude` and `codex` sessions.
- After a daemon restart Sentinel needs a daemon API handle. It gets one from the first hook, tool or RPC call, or by connecting itself after about a minute; self-connect works only when the daemon listens on a loopback TCP address.
- Agents that run as the same OS user can edit the settings file and the `ntfy-url` file. Every settings change is audited with old and new hashes, and `sentinel.status` shows a hash of the push URL, but this is detection, not prevention.
- The watchdog only reports agents that were closed; it never reopens them (W6 and W6b reopen only a steward lead, only after a requested reboot or daemon restart).
- Sentinel is not a general scheduler. Timed wakes are one-shot prompts to agents, with no repetition; Sentinel never runs steps or commands itself.

## Development

```bash
npm install          # dev dependencies: Paseo plugin SDK, zod, TypeScript
npm test             # node --test, no daemon needed
npx tsc              # type check
```

`e2e/rig.sh` starts one throwaway daemon on a loopback port with a scratch `PASEO_HOME` and the mock provider, and `e2e/run.mjs` drives it.
Set `PASEO_BIN` to the `paseo` binary and `PASEO_CLIENT_DIST` to the `@getpaseo/client/dist` directory of the same install.
The rig refuses to start on the default daemon port 6767.
Results are in [`e2e/RESULTS.md`](e2e/RESULTS.md).

## License

[MIT](LICENSE)

// Settings: defaults and clamping in plain TS (unit-testable); index.server.ts registers a zod schema that mirrors it.
// Defaults are the safe install defaults: no respawn, Sentinel never
// reopens a closed agent, at most 3 reopens an hour, none while daemon memory is high or right after a restart.

export interface Settings {
  enabled: boolean;
  tickSeconds: number;
  /** Paths that file checks may read, besides <plugin-data>/sentinel/shared. */
  allowedRoots: string[];
  defaultRetries: number;
  /** Cap on wakes per (root agent lineage, expectation name); re-arming never resets it. */
  maxRetries: number;
  retryWindowMinutes: number;
  maxExpectationsPerAgent: number;
  maxArmedTotal: number;
  /** Start a fresh agent when the owner is confirmed gone (never when archived or closed). Off by default. */
  respawn: boolean;
  maxRespawnsPerDay: number;
  /** Wakes that reopen a closed or errored session, plus respawns, box-wide. */
  maxReopensPerHour: number;
  /** No reopen or respawn for this long after a daemon restart. */
  reopenHoldMinutes: number;
  /** No reopen or respawn while the daemon cgroup's working set is at or above this share of memory.max. */
  memoryGuardPercent: number;
  permissionNotifyMinutes: number;
  permissionRepeatMinutes: number;
  permissionMaxLevel: number;
  wakeOnError: boolean;
  wakeOnFailedTurn: boolean;
  wakeOnBackgroundLoss: boolean;
  watchBackgroundAgents: boolean;
  /** An agent with label <optOutLabel>=off is never woken, and its permissions are not reported. */
  optOutLabel: string;
  /** Owner-facing agent (for example your own chat with the agents) whose timeline also gets a fixed-template line. Never prompted. */
  ownerDeskAgentId: string;
  deskFromLevel: number;
  ntfyFromLevel: number;
  maxWakesPerAgentPerHour: number;
  maxExpectationWakesPerHour: number;
  /** Fairness: wakes per lineage root per hour (the global caps are only ceilings). */
  maxWakesPerRootPerHour: number;
  maxWatchdogWakesPerHour: number;
  /** Push budgets (ntfy, desk). Approvals have their own budget and go first; local channels are never limited. */
  maxApprovalPushPerHour: number;
  maxOtherPushPerHour: number;
  maxOwnerPushPerHour: number;
  maxPushPerSourcePerHour: number;
  maxActionsPerTick: number;
  deferMaxMinutes: number;
  selfConnect: boolean;
  /** Inject the expect tools into claude/codex sessions (the only work on the agent-open path). */
  injectTools: boolean;
  /** W5: steward registry files (absolute, under allowedRoots), each bound to the one agent it may wake. Empty = off. */
  stewardRegistries: Array<{ path: string; lead: string }>;
  /** W5: the command a lead gets after a daemon restart, followed by the registry id. Empty = no resume wakes. */
  stewardResumeCommand: string;
  /** W6: after a kernel reboot that the runner log shows was requested (a "start reboot" or "end reboot rc=0" line at
   *  most 15 min before the kernel boot and after the registry was armed), reopen the closed lead of each armed
   *  registry with the resume command, once per boot; any other reboot gets one owner notice. W6b, the same setting:
   *  after a daemon restart without a kernel reboot, reopen it likewise when a release step (RELEASE_STEPS) started at
   *  most 60 min before the daemon came up and after the registry was armed; otherwise W5. Off = W5 (never reopen). */
  stewardResumeAfterTriggeredReboot: boolean;
  stewardRowMinutes: number;
  stewardOwnerMinutes: number;
  stewardVerifyMinutes: number;
  stewardWatchdogMinutes: number;
  stewardRecurrenceHours: number;
  /** W7: a timed wake not delivered this long after its time (the daemon was down, the target busy or held back) is
   *  not delivered late; the owner is told. A wake's own expires_after overrides it. */
  timedWakeGraceMinutes: number;
  /** W7: timed wakes delivered per hour, box-wide (the per-agent cap maxWakesPerAgentPerHour applies too). */
  maxTimedWakesPerHour: number;
}

export const DEFAULTS: Settings = {
  enabled: true,
  tickSeconds: 60,
  allowedRoots: [],
  defaultRetries: 2,
  maxRetries: 5,
  retryWindowMinutes: 30,
  maxExpectationsPerAgent: 20,
  maxArmedTotal: 300,
  respawn: false,
  maxRespawnsPerDay: 3,
  maxReopensPerHour: 3,
  reopenHoldMinutes: 10,
  memoryGuardPercent: 80,
  permissionNotifyMinutes: 10,
  permissionRepeatMinutes: 30,
  permissionMaxLevel: 4,
  wakeOnError: true,
  wakeOnFailedTurn: true,
  wakeOnBackgroundLoss: true,
  watchBackgroundAgents: true,
  optOutLabel: "sentinel",
  ownerDeskAgentId: "",
  deskFromLevel: 2,
  ntfyFromLevel: 1,
  maxWakesPerAgentPerHour: 3,
  maxExpectationWakesPerHour: 20,
  maxWakesPerRootPerHour: 3,
  maxWatchdogWakesPerHour: 6,
  maxApprovalPushPerHour: 12,
  maxOtherPushPerHour: 6,
  maxOwnerPushPerHour: 6,
  maxPushPerSourcePerHour: 2,
  maxActionsPerTick: 5,
  deferMaxMinutes: 120,
  selfConnect: true,
  injectTools: true,
  stewardRegistries: [],
  stewardResumeCommand: "",
  stewardResumeAfterTriggeredReboot: false,
  stewardRowMinutes: 15,
  stewardOwnerMinutes: 45,
  stewardVerifyMinutes: 20,
  stewardWatchdogMinutes: 5,
  stewardRecurrenceHours: 24,
  timedWakeGraceMinutes: 120,
  maxTimedWakesPerHour: 20,
};

const clamp = (v: unknown, lo: number, hi: number, d: number) => {
  const n = typeof v === "number" && Number.isFinite(v) ? Math.round(v) : d;
  return Math.min(hi, Math.max(lo, n));
};
const bool = (v: unknown, d: boolean) => (typeof v === "boolean" ? v : d);

/** Any input (partial, junk, wrong types) -> a complete, bounded Settings. */
export function normalizeSettings(raw: unknown): Settings {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const D = DEFAULTS;
  const roots = Array.isArray(r.allowedRoots) ? r.allowedRoots.filter((x): x is string => typeof x === "string" && x.startsWith("/") && x.length > 1 && x.length < 512 && !x.includes("\0")).slice(0, 16) : D.allowedRoots;
  const label = typeof r.optOutLabel === "string" && /^[A-Za-z0-9._/-]{1,64}$/.test(r.optOutLabel) ? r.optOutLabel : D.optOutLabel;
  const desk = typeof r.ownerDeskAgentId === "string" && /^[A-Za-z0-9_-]{0,64}$/.test(r.ownerDeskAgentId) ? r.ownerDeskAgentId : D.ownerDeskAgentId;
  const maxRetries = clamp(r.maxRetries, 0, 10, D.maxRetries);
  const regs = Array.isArray(r.stewardRegistries) ? r.stewardRegistries.filter((x): x is { path: string; lead: string } => {
    const o = x as Record<string, unknown> | null;
    return !!o && typeof o === "object" && typeof o.path === "string" && /^\/[A-Za-z0-9._/-]{1,500}$/.test(o.path) && !o.path.split("/").includes("..")
      && typeof o.lead === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(o.lead);
  }).map((o) => ({ path: o.path, lead: o.lead })).slice(0, 8) : D.stewardRegistries;
  const resume = typeof r.stewardResumeCommand === "string" && (r.stewardResumeCommand === "" || /^\/[a-z0-9][a-z0-9-]{0,40}( [a-z0-9][a-z0-9-]{0,20}){0,2}$/.test(r.stewardResumeCommand)) ? r.stewardResumeCommand : D.stewardResumeCommand;
  return {
    enabled: bool(r.enabled, D.enabled),
    tickSeconds: clamp(r.tickSeconds, 15, 600, D.tickSeconds),
    allowedRoots: roots,
    defaultRetries: Math.min(maxRetries, clamp(r.defaultRetries, 0, 10, D.defaultRetries)),
    maxRetries,
    retryWindowMinutes: clamp(r.retryWindowMinutes, 1, 24 * 60, D.retryWindowMinutes),
    maxExpectationsPerAgent: clamp(r.maxExpectationsPerAgent, 1, 100, D.maxExpectationsPerAgent),
    maxArmedTotal: clamp(r.maxArmedTotal, 1, 300, D.maxArmedTotal),
    respawn: bool(r.respawn, D.respawn),
    maxRespawnsPerDay: clamp(r.maxRespawnsPerDay, 0, 10, D.maxRespawnsPerDay),
    maxReopensPerHour: clamp(r.maxReopensPerHour, 0, 20, D.maxReopensPerHour),
    reopenHoldMinutes: clamp(r.reopenHoldMinutes, 1, 120, D.reopenHoldMinutes),
    memoryGuardPercent: clamp(r.memoryGuardPercent, 30, 95, D.memoryGuardPercent),
    permissionNotifyMinutes: clamp(r.permissionNotifyMinutes, 1, 24 * 60, D.permissionNotifyMinutes),
    permissionRepeatMinutes: clamp(r.permissionRepeatMinutes, 5, 24 * 60, D.permissionRepeatMinutes),
    permissionMaxLevel: clamp(r.permissionMaxLevel, 1, 10, D.permissionMaxLevel),
    wakeOnError: bool(r.wakeOnError, D.wakeOnError),
    wakeOnFailedTurn: bool(r.wakeOnFailedTurn, D.wakeOnFailedTurn),
    wakeOnBackgroundLoss: bool(r.wakeOnBackgroundLoss, D.wakeOnBackgroundLoss),
    watchBackgroundAgents: bool(r.watchBackgroundAgents, D.watchBackgroundAgents),
    optOutLabel: label,
    ownerDeskAgentId: desk,
    deskFromLevel: clamp(r.deskFromLevel, 1, 10, D.deskFromLevel),
    ntfyFromLevel: clamp(r.ntfyFromLevel, 1, 10, D.ntfyFromLevel),
    maxWakesPerAgentPerHour: clamp(r.maxWakesPerAgentPerHour, 1, 30, D.maxWakesPerAgentPerHour),
    maxExpectationWakesPerHour: clamp(r.maxExpectationWakesPerHour, 1, 100, D.maxExpectationWakesPerHour),
    maxWakesPerRootPerHour: clamp(r.maxWakesPerRootPerHour, 1, 30, D.maxWakesPerRootPerHour),
    maxOwnerPushPerHour: clamp(r.maxOwnerPushPerHour, 1, 100, D.maxOwnerPushPerHour),
    maxWatchdogWakesPerHour: clamp(r.maxWatchdogWakesPerHour, 0, 100, D.maxWatchdogWakesPerHour),
    maxApprovalPushPerHour: clamp(r.maxApprovalPushPerHour, 1, 100, D.maxApprovalPushPerHour),
    maxOtherPushPerHour: clamp(r.maxOtherPushPerHour, 0, 100, D.maxOtherPushPerHour),
    maxPushPerSourcePerHour: clamp(r.maxPushPerSourcePerHour, 1, 20, D.maxPushPerSourcePerHour),
    maxActionsPerTick: clamp(r.maxActionsPerTick, 1, 50, D.maxActionsPerTick),
    deferMaxMinutes: clamp(r.deferMaxMinutes, 5, 7 * 24 * 60, D.deferMaxMinutes),
    selfConnect: bool(r.selfConnect, D.selfConnect),
    injectTools: bool(r.injectTools, D.injectTools),
    stewardRegistries: regs,
    stewardResumeCommand: resume,
    stewardResumeAfterTriggeredReboot: bool(r.stewardResumeAfterTriggeredReboot, D.stewardResumeAfterTriggeredReboot),
    stewardRowMinutes: clamp(r.stewardRowMinutes, 2, 240, D.stewardRowMinutes),
    stewardOwnerMinutes: clamp(r.stewardOwnerMinutes, 5, 24 * 60, D.stewardOwnerMinutes),
    stewardVerifyMinutes: clamp(r.stewardVerifyMinutes, 2, 24 * 60, D.stewardVerifyMinutes),
    stewardWatchdogMinutes: clamp(r.stewardWatchdogMinutes, 1, 120, D.stewardWatchdogMinutes),
    stewardRecurrenceHours: clamp(r.stewardRecurrenceHours, 1, 168, D.stewardRecurrenceHours),
    timedWakeGraceMinutes: clamp(r.timedWakeGraceMinutes, 5, 24 * 60, D.timedWakeGraceMinutes),
    maxTimedWakesPerHour: clamp(r.maxTimedWakesPerHour, 1, 100, D.maxTimedWakesPerHour),
  };
}

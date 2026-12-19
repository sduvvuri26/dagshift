import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { CommandSubagentRunner, LocalSandbox, createShellSubagentProfile } from "@future-agi/omega-core";

import { checkDag, formatFindings, ruffSafeFix } from "../checks.ts";
import type { Finding } from "../checks.ts";
import type { CrewConfig } from "../config.ts";
import { fillCommand } from "../exec.ts";
import { branchFor, cleanWorktree, commitAll, dagStem, ensureWorktree } from "../git.ts";
import type { Ledger } from "../ledger.ts";

const AGENT = "migrator";
const EXIT_CONNECTION_LOST = 75;
const EXIT_TERMINATED = 143;
/** Wait when a limit message gives no reset time, and the longest wait we ever accept. */
const DEFAULT_WAIT_MS = 15 * 60_000;
const MAX_WAIT_MS = 5 * 60 * 60_000;
const MIN_WAIT_MS = 30_000;

/**
 * Wording of a plan usage/rate limit, matched case-insensitively against the error and final text of a failed run.
 * Claude Code messages read like "Claude AI usage limit reached|<epoch>" or "You've hit your limit · resets 3pm".
 */
export const RATE_LIMIT_PATTERNS: readonly RegExp[] = [
  /usage limit/i,
  /rate[ _-]?limit/i,
  /limit reached/i,
  /hit your (?:\w+ )?limit/i,
  /reached your (?:\w+ )?limit/i,
  /resets? at/i,
];

/** A temporary provider outage: Tirion should be run again later, and the wait is not a failed pass. */
export function isProviderOutage(text: string): boolean {
  return (
    /provider stream failed/i.test(text) ||
    /stopped before it answered/i.test(text) ||
    (/connection/i.test(text) && /lost/i.test(text)) ||
    /overloaded/i.test(text) ||
    /\b50[23]\b/.test(text)
  );
}

/** Waits between provider retries, in minutes (the last one repeats), and the most a DAG waits in total. */
const PROVIDER_BACKOFF_MIN = [1, 2, 5, 10];
const PROVIDER_BUDGET_MS = 60 * 60_000;

/** How long to wait before provider retry number `attempt` (0-based), given what was already waited; 0 means give up. */
export function providerWaitMs(attempt: number, waitedMs: number): number {
  const minutes = PROVIDER_BACKOFF_MIN[Math.min(attempt, PROVIDER_BACKOFF_MIN.length - 1)] ?? 10;
  return Math.max(0, Math.min(minutes * 60_000, PROVIDER_BUDGET_MS - waitedMs));
}

export type TirionStatus = "ok" | "timed_out" | "asked" | "rate_limited" | "provider_retry" | "failed";

export interface TirionOutput {
  summary: string;
  costUsd: number;
  /** Part of the cost the Claude plan covers (subscription_covered_usd_micros), in dollars. */
  coveredUsd: number;
  sessionId: string | undefined;
  denied: number;
  error: string | undefined;
}

export interface TirionRun extends TirionOutput {
  status: TirionStatus;
  exitCode: number;
  /** When a usage limit was hit and the text said when it resets. */
  resetAt: Date | undefined;
}

export interface MigrateResult {
  pass: number;
  changed: boolean;
  tirion: TirionRun | undefined;
  remaining: Finding[];
}

export interface MigrateHooks {
  /** Replaces the real sleep while waiting for a usage limit to reset (tests). */
  sleep?: (ms: number) => Promise<void>;
}

export function taskPrompt(dagFile: string, findings: Finding[], feedback: string, pass: number): string {
  const lines = [
    `# Migrate one Airflow 2 DAG to Airflow 3 (pass ${pass})`,
    "",
    `File to migrate: \`${dagFile}\``,
    "",
    "Edit **only that file**. Keep its behaviour: the dag_id, task_ids, what the schedule means, and the task",
    "dependencies must all stay the same.",
    "",
    "## Findings to fix",
    formatFindings(findings),
    "",
    "## Feedback from the last check",
    feedback.trim() === "" ? "(none yet: this is the first pass)" : feedback.trim(),
    "",
    "## Rules",
    "- Prefer `airflow.sdk` imports and `airflow.providers.standard.*` operators and sensors.",
    "- `schedule_interval` becomes `schedule`.",
    "- Set `catchup` explicitly to what the DAG relied on (Airflow 2 defaulted to True).",
    "- Replace removed context variables (execution_date, next_ds, yesterday_ds, ...) with their Airflow 3 equivalents.",
    "- `xcom_pull` must name `task_ids`.",
    "- Replace SubDAGs with TaskGroups.",
    "- Replace Dataset with Asset.",
    "- No metadata-DB sessions in tasks (use the REST API instead).",
    "- Add no new dependencies, touch no other files, make no commits and leave no unused imports.",
    "",
    "If a safe migration needs a human decision, leave the file unchanged and answer with one sentence",
    "starting `NEEDS HUMAN:`.",
    "",
  ];
  return lines.join("\n");
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Read a micro-dollar field from usage.session, falling back to usage.turn; returns dollars (0 when absent). */
function usageUsd(usage: Record<string, unknown> | undefined, key: string): number {
  for (const scope of ["session", "turn"]) {
    const value = asRecord(usage?.[scope])?.[key];
    if (typeof value === "number" && Number.isFinite(value)) return value / 1_000_000;
  }
  return 0;
}

/** Read Tirion's `--format result-json` object; anything that is not that object becomes the summary. */
export function parseTirionOutput(stdout: string): TirionOutput {
  const text = stdout.trim();
  const candidates = [text, ...text.split("\n").reverse().filter((l) => l.trim().startsWith("{"))];
  for (const candidate of candidates) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(candidate);
    } catch {
      continue;
    }
    const obj = asRecord(parsed);
    if (!obj) continue;
    const error = typeof obj.error === "string" && obj.error !== "" ? obj.error : undefined;
    const finalText = typeof obj.final_text === "string" ? obj.final_text.trim() : "";
    const denied = asRecord(obj.permissions)?.denied;
    return {
      summary: finalText || error || "",
      costUsd: usageUsd(asRecord(obj.usage), "estimated_usd_micros"),
      coveredUsd: usageUsd(asRecord(obj.usage), "subscription_covered_usd_micros"),
      sessionId: typeof obj.session_id === "string" ? obj.session_id : undefined,
      denied: typeof denied === "number" ? denied : 0,
      error,
    };
  }
  return { summary: text, costUsd: 0, coveredUsd: 0, sessionId: undefined, denied: 0, error: undefined };
}

/** Parse "resets at <time>" or "resets in 2h 30m" out of a limit message. */
export function parseResetTime(text: string, now: Date = new Date()): Date | undefined {
  // Bounded quantifiers and a short tail keep every match linear in the input.
  const lead = /resets?\s{1,10}in\b/i.exec(text);
  if (lead) {
    const tail = text.slice(lead.index + lead[0].length, lead.index + lead[0].length + 60);
    const hours = /(\d{1,4})\s{0,5}h/i.exec(tail)?.[1];
    const minutes = /(\d{1,4})\s{0,5}m/i.exec(tail)?.[1];
    if (hours || minutes) {
      const ms = (Number(hours ?? 0) * 60 + Number(minutes ?? 0)) * 60_000;
      return new Date(now.getTime() + ms);
    }
  }
  const at = /resets?\s{1,10}(?:at\s{1,10})?([^\n(]+)/i.exec(text);
  const epoch = /limit reached\|(\d{10})/i.exec(text);
  if (epoch?.[1]) return new Date(Number(epoch[1]) * 1000);
  if (!at?.[1]) return undefined;
  let candidate = at[1].trim();
  while (candidate !== "" && ".,;".includes(candidate.slice(-1))) candidate = candidate.slice(0, -1);
  if (/\d{4}/.test(candidate)) {
    const parsed = Date.parse(candidate);
    if (!Number.isNaN(parsed)) return new Date(parsed);
  }
  const clock = /^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i.exec(candidate);
  if (!clock?.[1]) return undefined;
  let hour = Number(clock[1]);
  const minute = Number(clock[2] ?? 0);
  const meridiem = clock[3]?.toLowerCase();
  if (meridiem === "pm" && hour < 12) hour += 12;
  if (meridiem === "am" && hour === 12) hour = 0;
  if (hour > 23 || minute > 59) return undefined;
  const reset = new Date(now);
  reset.setHours(hour, minute, 0, 0);
  if (reset.getTime() <= now.getTime()) reset.setDate(reset.getDate() + 1);
  return reset;
}

export function detectRateLimit(text: string, now: Date = new Date()): { limited: boolean; resetAt: Date | undefined } {
  const limited = RATE_LIMIT_PATTERNS.some((pattern) => pattern.test(text));
  return { limited, resetAt: limited ? parseResetTime(text, now) : undefined };
}

/** How long to sleep for a usage limit: until the reset (plus a margin), 15 minutes when unknown, at most 5 hours. */
export function waitMs(resetAt: Date | undefined, now: Date = new Date()): number {
  if (!resetAt) return DEFAULT_WAIT_MS;
  return Math.min(MAX_WAIT_MS, Math.max(MIN_WAIT_MS, resetAt.getTime() - now.getTime() + MIN_WAIT_MS));
}

/** Map a finished run to a status. Usage-limit wording only counts when the run did not succeed. */
export function classifyTirion(exitCode: number, timedOut: boolean, parsed: TirionOutput, now: Date = new Date()): {
  status: TirionStatus;
  resetAt: Date | undefined;
} {
  if (timedOut || exitCode === EXIT_TERMINATED) return { status: "timed_out", resetAt: undefined };
  if (parsed.denied > 0) return { status: "asked", resetAt: undefined };
  if (exitCode === 0 && parsed.error === undefined) return { status: "ok", resetAt: undefined };
  const limit = detectRateLimit(`${parsed.error ?? ""}\n${parsed.summary}`, now);
  if (limit.limited) return { status: "rate_limited", resetAt: limit.resetAt };
  if (exitCode === EXIT_CONNECTION_LOST || isProviderOutage(`${parsed.error ?? ""}\n${parsed.summary}`)) {
    return { status: "provider_retry", resetAt: undefined };
  }
  return { status: "failed", resetAt: undefined };
}

/** Variables Tirion's "Claude plan" provider needs and the sandbox would strip. Always passed on. */
const TIRION_BASE_ENV = ["USER", "LOGNAME"];

/** Names of the environment variables passed to Tirion: USER and LOGNAME, plus those in DAGSHIFT_TIRION_ENV. */
export function tirionEnvNames(env: Record<string, string | undefined> = process.env): string[] {
  const extra = (env.DAGSHIFT_TIRION_ENV ?? "")
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name.length > 0);
  return [...new Set([...TIRION_BASE_ENV, ...extra])];
}

/** Run Tirion headlessly as a supervised Omega shell subagent inside the DAG's worktree. */
export async function runTirion(
  config: CrewConfig,
  worktree: string,
  taskFile: string,
  task: string,
): Promise<TirionRun> {
  const argv = fillCommand(config.tirionCommand, { task: taskFile, worktree, timeout: config.tirionTimeoutSec });
  const [command, ...args] = argv;
  if (!command) throw new Error("tirionCommand is empty");
  const secretEnv = tirionEnvNames();
  const profile = createShellSubagentProfile({
    id: "tirion-migrator",
    name: "Tirion migrator",
    command,
    args,
    cwd: worktree,
    // Tirion enforces --timeout itself (exit 143); this outer limit only catches a hung process.
    timeoutMs: (config.tirionTimeoutSec + 60) * 1000,
  });
  const runner = new CommandSubagentRunner();
  const sandbox = new LocalSandbox({ mode: "local", root: worktree, inheritEnv: false, secretEnv });

  let result = await runner.run({ task, profile, sandbox, cwd: worktree, stdin: "" });
  if (result.exitCode === EXIT_CONNECTION_LOST) {
    result = await runner.run({ task, profile, sandbox, cwd: worktree, stdin: "" });
  }
  const parsed = parseTirionOutput(result.stdout);
  const error = parsed.error ?? (result.exitCode !== 0 ? result.stderr.trim().slice(-500) || undefined : undefined);
  const output = { ...parsed, error };
  const { status, resetAt } = classifyTirion(result.exitCode, result.timedOut, output);
  return { ...output, status, exitCode: result.exitCode, resetAt };
}

function realSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function lastTirionSummary(ledger: Ledger, dagFile: string): string {
  const ends = ledger.events({ dagFile }).filter((e) => e.kind === "tirion-end");
  const data = ends[ends.length - 1]?.data as { summary?: string } | null | undefined;
  return data?.summary ?? "";
}

/** One migration pass for one DAG: Ruff's safe fixes first, then Tirion only if findings remain. */
export async function migrate(
  config: CrewConfig,
  ledger: Ledger,
  dagFile: string,
  hooks: MigrateHooks = {},
): Promise<MigrateResult> {
  const sleep = hooks.sleep ?? realSleep;
  const pass = (ledger.dag(dagFile)?.passes ?? 0) + 1;
  const worktree = await ensureWorktree(config, dagFile);
  await cleanWorktree(worktree);
  ledger.update(dagFile, {
    status: "running",
    branch: branchFor(config, dagFile),
    started_at: ledger.dag(dagFile)?.started_at ?? new Date().toISOString(),
  });

  let changed = false;
  if (pass === 1) {
    await ruffSafeFix(dagFile, worktree, config.airflow3Python);
    changed = (await commitAll(worktree, `Apply Ruff safe Airflow 3 fixes to ${dagStem(dagFile)}`)) || changed;
  }

  let check = await checkDag(config.airflow3Python, dagFile, worktree);
  if (check.passed) {
    ledger.update(dagFile, { passes: pass });
    ledger.log(AGENT, dagFile, "pass", `pass ${pass}: already passes, Tirion not needed`, { changed });
    return { pass, changed, tirion: undefined, remaining: [] };
  }

  const previous = pass > 1 ? lastTirionSummary(ledger, dagFile) : "";
  // The verifier saves its feedback (remaining findings or quality-gate issues) under this meta key.
  const saved = ledger.getMeta(`feedback:${dagFile}`)?.trim() ?? "";
  const feedback =
    saved !== ""
      ? saved
      : pass > 1
        ? `Pass ${pass - 1} left these findings:\n${formatFindings(check.findings)}` +
          (previous ? `\n\nWhat the last pass reported: ${previous}` : "")
        : "";
  const task = taskPrompt(dagFile, check.findings, feedback, pass);
  const taskFile = join(config.stateDir, "tasks", `${dagStem(dagFile)}.pass${pass}.md`);
  mkdirSync(join(config.stateDir, "tasks"), { recursive: true });
  writeFileSync(taskFile, task);

  let tirion: TirionRun;
  let providerRetries = 0;
  let providerWaitedMs = 0;
  for (;;) {
    ledger.log(AGENT, dagFile, "tirion-start", `pass ${pass}`, { taskFile });
    tirion = await runTirion(config, worktree, taskFile, task);
    ledger.addCost(dagFile, tirion.costUsd, tirion.coveredUsd);
    ledger.log(AGENT, dagFile, "tirion-end", `${tirion.status} (exit ${tirion.exitCode})`, {
      status: tirion.status,
      costUsd: tirion.costUsd,
      coveredUsd: tirion.coveredUsd,
      sessionId: tirion.sessionId,
      summary: tirion.summary.slice(0, 2000),
    });
    if (tirion.status === "provider_retry") {
      await cleanWorktree(worktree);
      const message = (tirion.error ?? tirion.summary).slice(0, 500);
      const ms = providerWaitMs(providerRetries, providerWaitedMs);
      if (ms <= 0) {
        // A tool failure, not a failed pass: the crew's cooldown handles it.
        throw new Error(
          `Tirion's provider was unavailable on ${dagFile} for ${Math.round(PROVIDER_BUDGET_MS / 60_000)} min: ${message}`.slice(0, 1000),
        );
      }
      ledger.log(AGENT, dagFile, "provider-retry", `provider outage; waiting ${Math.round(ms / 60_000)} min, then trying again`, {
        waitMs: ms,
        attempt: providerRetries + 1,
        waitedMs: providerWaitedMs,
        message,
      });
      providerRetries += 1;
      providerWaitedMs += ms;
      await sleep(ms);
      continue;
    }
    if (tirion.status !== "rate_limited") break;
    await cleanWorktree(worktree);
    const ms = waitMs(tirion.resetAt);
    ledger.log(AGENT, dagFile, "rate-limited", `plan usage limit reached; waiting ${Math.round(ms / 60_000)} min`, {
      resetAt: tirion.resetAt?.toISOString() ?? null,
      waitMs: ms,
      message: (tirion.error ?? tirion.summary).slice(0, 500),
    });
    await sleep(ms);
  }

  const needsHuman = /NEEDS HUMAN:/.test(tirion.summary);
  if (tirion.status === "failed" && !needsHuman) {
    await cleanWorktree(worktree);
    throw new Error(`Tirion failed on ${dagFile}: ${tirion.error ?? tirion.summary}`.slice(0, 1000));
  }

  changed = (await commitAll(worktree, `Migrate ${dagStem(dagFile)} to Airflow 3 (pass ${pass})`)) || changed;
  check = await checkDag(config.airflow3Python, dagFile, worktree);
  ledger.update(dagFile, { passes: pass, best_guess: tirion.summary.slice(0, 1000) });
  return { pass, changed, tirion, remaining: check.findings };
}

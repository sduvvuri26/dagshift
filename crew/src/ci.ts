import type { GithubConfig } from "./config.ts";
import { jobsForRun, workflowRunsForSha } from "./github.ts";
import type { WorkflowRun } from "./github.ts";

/** The GitHub Actions workflow whose run decides whether a DAG is ready. */
export const CI_WORKFLOW = "CI";
export const CI_POLL_MS = 30_000;
export const CI_TIMEOUT_MS = 40 * 60_000;

export interface CiResult {
  status: "success" | "failure" | "timeout";
  /** The run's page, or "" when no run ever appeared. */
  url: string;
  durationMs: number;
  /** "CI failed: <job / step>" or "CI did not finish in 40 min"; empty on success. */
  detail: string;
}

export interface CiOptions {
  /** Replaces the real sleep between polls (tests). */
  sleep?: (ms: number) => Promise<void>;
  /** Replaces the clock (tests); milliseconds. */
  now?: () => number;
  pollMs?: number;
  timeoutMs?: number;
  /** Told about `ci-wait` and `ci-done`. */
  onEvent?: (kind: "ci-wait" | "ci-done", message: string, data: Record<string, unknown>) => void;
}

const FAILED_CONCLUSIONS = new Set(["failure", "timed_out", "cancelled", "startup_failure", "action_required"]);

function realSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function latest(runs: WorkflowRun[]): WorkflowRun | undefined {
  return runs.reduce<WorkflowRun | undefined>((best, run) => (best === undefined || run.id > best.id ? run : best), undefined);
}

/** How long the run took according to GitHub, when it says. */
function runMs(run: WorkflowRun): number | undefined {
  const from = Date.parse(run.startedAt ?? "");
  const to = Date.parse(run.updatedAt ?? "");
  return Number.isFinite(from) && Number.isFinite(to) && to >= from ? to - from : undefined;
}

/** "<job> / <step>" of the first failed step, else the first failed job, else the run's conclusion. */
async function failedName(gh: GithubConfig, run: WorkflowRun, fetchFn: typeof fetch): Promise<string> {
  const jobs = await jobsForRun(gh, run.id, fetchFn);
  const job = jobs.find((j) => j.conclusion !== null && FAILED_CONCLUSIONS.has(j.conclusion));
  if (job) {
    const step = job.steps.find((s) => s.conclusion !== null && FAILED_CONCLUSIONS.has(s.conclusion));
    return step ? `${job.name} / ${step.name}` : job.name;
  }
  return `run ${run.conclusion ?? "ended without a result"}`;
}

/**
 * Wait for the run of the "CI" workflow for commit `sha`: poll every 30 s, give up after 40 min.
 * A GitHub API error is thrown (a tool failure, not a problem with the DAG).
 */
export async function waitForCi(
  gh: GithubConfig,
  sha: string,
  options: CiOptions = {},
  fetchFn: typeof fetch = fetch,
): Promise<CiResult> {
  const sleep = options.sleep ?? realSleep;
  const now = options.now ?? Date.now;
  const pollMs = options.pollMs ?? CI_POLL_MS;
  const timeoutMs = options.timeoutMs ?? CI_TIMEOUT_MS;
  const emit = options.onEvent ?? (() => undefined);
  const started = now();

  emit("ci-wait", `waiting for the ${CI_WORKFLOW} workflow on ${sha.slice(0, 7)}`, { sha, pollMs, timeoutMs });
  let announced = "";
  for (;;) {
    const run = latest((await workflowRunsForSha(gh, sha, fetchFn)).filter((r) => r.name === CI_WORKFLOW));
    if (run && run.url !== announced) {
      announced = run.url;
      emit("ci-wait", `${CI_WORKFLOW} run ${run.url} is ${run.status}`, { sha, runUrl: run.url, status: run.status });
    }

    if (run && run.status === "completed") {
      const durationMs = runMs(run) ?? now() - started;
      if (run.conclusion === "success") {
        const result: CiResult = { status: "success", url: run.url, durationMs, detail: "" };
        emit("ci-done", `${CI_WORKFLOW} passed in ${Math.round(durationMs / 1000)} s: ${run.url}`, { ...result });
        return result;
      }
      const result: CiResult = {
        status: "failure",
        url: run.url,
        durationMs,
        detail: `CI failed: ${await failedName(gh, run, fetchFn)}`,
      };
      emit("ci-done", `${result.detail} (${run.url})`, { ...result });
      return result;
    }

    const waited = now() - started;
    if (waited >= timeoutMs) {
      const result: CiResult = {
        status: "timeout",
        url: run?.url ?? "",
        durationMs: waited,
        detail: `CI did not finish in ${Math.round(timeoutMs / 60_000)} min`,
      };
      emit("ci-done", result.detail, { ...result });
      return result;
    }
    await sleep(Math.min(pollMs, timeoutMs - waited));
  }
}

import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";

import type { CrewConfig } from "./config.ts";
import { exec, mustExec } from "./exec.ts";
import { closePr, commentOnPr, deleteBranch, listOpenPrs } from "./github.ts";
import type { OpenPr } from "./github.ts";

export const RESET_COMMENT = "Closed by dagshift reset before a new run";

/** What the crew keeps in its state directory, as in `make clean` (the Airflow home is not the crew's state). */
const STATE_ENTRIES = ["crew.sqlite", "crew.sqlite-wal", "crew.sqlite-shm", "worktrees", "tasks", "report", "night.log"];

export interface ResetOptions {
  /** Without it nothing is changed: the plan is only printed. */
  yes: boolean;
  fetchFn?: typeof fetch;
  out?: (line: string) => void;
}

export interface ResetResult {
  dryRun: boolean;
  /** Numbers of the PRs closed (or that would be). */
  prs: number[];
  /** Remote branches deleted (or that would be). */
  remoteBranches: string[];
  /** Local branches deleted (or that would be). */
  localBranches: string[];
  /** State paths removed (or that would be). */
  removed: string[];
}

/** The open PRs whose head branch (in this repository, not a fork) starts with the prefix. Never the base branch. */
export function prefixedPrs(prs: OpenPr[], prefix: string, baseBranch: string): OpenPr[] {
  return prs.filter((pr) => pr.sameRepo && pr.branch.startsWith(prefix) && pr.branch !== baseBranch);
}

async function localBranches(config: CrewConfig): Promise<{ doomed: string[]; kept: string[] }> {
  const refs = await mustExec("git", ["for-each-ref", "--format=%(refname:short)", "refs/heads"], { cwd: config.repoDir });
  const current = (await exec("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: config.repoDir })).stdout.trim();
  const matching = refs.stdout
    .split("\n")
    .map((name) => name.trim())
    .filter((name) => name.startsWith(config.branchPrefix) && name !== config.baseBranch);
  return { doomed: matching.filter((name) => name !== current), kept: matching.filter((name) => name === current) };
}

/**
 * Prepare a clean re-run: close the crew's open PRs (with a comment) and delete their remote branches, delete the local
 * branches with the crew's prefix, prune git worktrees and remove the crew state. Only branches that start with the
 * prefix are touched, never the base branch. A GitHub error is thrown before anything local is changed.
 */
export async function reset(config: CrewConfig, options: ResetOptions): Promise<ResetResult> {
  const out = options.out ?? (() => undefined);
  const fetchFn = options.fetchFn ?? fetch;
  const prefix = config.branchPrefix;
  if (prefix.trim() === "") throw new Error("refusing to reset: DAGSHIFT_BRANCH_PREFIX is empty, so it would match every branch");
  const act = options.yes;
  out(act ? `dagshift reset: acting on ${config.repoDir} (branch prefix "${prefix}")` : `dagshift reset (dry run: nothing is changed; add --yes to act) on ${config.repoDir}, branch prefix "${prefix}"`);

  const result: ResetResult = { dryRun: !act, prs: [], remoteBranches: [], localBranches: [], removed: [] };

  // GitHub first: if it fails, nothing local has been touched and the reset can simply be run again.
  if (!config.github) {
    out("GitHub is not configured (GITHUB_TOKEN and DAGSHIFT_GITHUB_REPO): no pull requests or remote branches to handle.");
  } else {
    const gh = config.github;
    const prs = prefixedPrs(await listOpenPrs(gh, fetchFn), prefix, config.baseBranch);
    if (prs.length === 0) out(`No open pull requests in ${gh.repo} from branches starting with "${prefix}".`);
    for (const pr of prs) {
      out(`${act ? "Closing" : "Would close"} PR #${pr.number} ${pr.url} (${pr.branch}): ${pr.title}`);
      if (act) {
        await commentOnPr(gh, pr.number, RESET_COMMENT, fetchFn);
        await closePr(gh, pr.number, fetchFn);
        await deleteBranch(gh, pr.branch, fetchFn);
      }
      out(`${act ? "Deleted" : "Would delete"} remote branch ${pr.branch}`);
      result.prs.push(pr.number);
      result.remoteBranches.push(pr.branch);
    }
  }

  const { doomed, kept } = await localBranches(config);
  const present = STATE_ENTRIES.map((name) => join(config.stateDir, name)).filter((path) => existsSync(path));
  for (const path of present) out(`${act ? "Removing" : "Would remove"} ${path}`);
  out(act ? "Pruning git worktrees" : "Would prune git worktrees");
  const hasOrigin = (await exec("git", ["remote", "get-url", "origin"], { cwd: config.repoDir })).code === 0;
  if (hasOrigin) out(act ? "Running git fetch --prune origin" : "Would run git fetch --prune origin");
  for (const name of kept) out(`Keeping local branch ${name}: it is checked out here`);
  for (const name of doomed) out(`${act ? "Deleting" : "Would delete"} local branch ${name}`);
  if (doomed.length === 0 && kept.length === 0) out(`No local branches start with "${prefix}".`);

  if (act) {
    for (const path of present) rmSync(path, { recursive: true, force: true });
    // The worktrees are gone from disk: prune them so their branches can be deleted.
    await mustExec("git", ["worktree", "prune"], { cwd: config.repoDir });
    for (const name of doomed) await mustExec("git", ["branch", "-D", name], { cwd: config.repoDir });
    // Forget the remote branches that were just deleted, so a new run's push is not rejected as "stale info".
    if (hasOrigin) await mustExec("git", ["fetch", "--prune", "origin"], { cwd: config.repoDir });
  }
  result.removed.push(...present);
  result.localBranches.push(...doomed);

  out(act ? "Reset done." : "Dry run only: run again with --yes to do this.");
  return result;
}

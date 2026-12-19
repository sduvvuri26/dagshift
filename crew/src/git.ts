import { existsSync, mkdirSync } from "node:fs";
import { basename, join } from "node:path";

import type { CrewConfig } from "./config.ts";
import { exec, mustExec } from "./exec.ts";

export function dagStem(file: string): string {
  return basename(file).replace(/\.py$/, "").replace(/[^A-Za-z0-9._-]/g, "-");
}

export function branchFor(config: CrewConfig, file: string): string {
  return `${config.branchPrefix}${dagStem(file)}`;
}

export function worktreeFor(config: CrewConfig, file: string): string {
  return join(config.stateDir, "worktrees", dagStem(file));
}

/** Reuse the DAG's worktree if present; otherwise add it, creating the branch from the base branch only if missing. */
export async function ensureWorktree(config: CrewConfig, file: string): Promise<string> {
  const path = worktreeFor(config, file);
  if (!existsSync(join(path, ".git"))) await addWorktree(config, file, path);
  return path;
}

async function addWorktree(config: CrewConfig, file: string, path: string): Promise<void> {
  const branch = branchFor(config, file);
  mkdirSync(join(config.stateDir, "worktrees"), { recursive: true });
  await exec("git", ["worktree", "prune"], { cwd: config.repoDir });
  const exists = await exec("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], { cwd: config.repoDir });
  if (exists.code === 0) {
    await mustExec("git", ["worktree", "add", path, branch], { cwd: config.repoDir });
  } else {
    await mustExec("git", ["worktree", "add", "-b", branch, path, config.baseBranch], { cwd: config.repoDir });
  }
}

export async function cleanWorktree(worktree: string): Promise<void> {
  await mustExec("git", ["reset", "--hard"], { cwd: worktree });
  await mustExec("git", ["clean", "-fd"], { cwd: worktree });
}

/** Commit everything; returns false when nothing changed. */
export async function commitAll(worktree: string, message: string): Promise<boolean> {
  await mustExec("git", ["add", "-A"], { cwd: worktree });
  const status = await mustExec("git", ["status", "--porcelain"], { cwd: worktree });
  if (status.stdout.trim() === "") return false;
  await mustExec(
    "git",
    [
      "-c",
      "user.name=DAGshift crew",
      "-c",
      "user.email=dagshift-crew@users.noreply.github.com",
      "commit",
      "-m",
      message,
    ],
    { cwd: worktree },
  );
  return true;
}

export async function diffFromBase(config: CrewConfig, worktree: string): Promise<string> {
  const result = await mustExec("git", ["diff", `${config.baseBranch}...HEAD`], { cwd: worktree });
  return result.stdout;
}

/**
 * Push `branch` with --force-with-lease. When git rejects it with "stale info" (our remote-tracking ref is out of date,
 * for example after the remote branch was deleted), refresh it with `git fetch --prune` and push once more.
 */
export async function pushBranch(worktree: string, branch: string, remote = "origin"): Promise<void> {
  const args = ["push", "--force-with-lease", remote, `${branch}:${branch}`];
  const first = await exec("git", args, { cwd: worktree });
  if (first.code === 0) return;
  if (!first.stderr.includes("stale info")) {
    await mustExec("git", args, { cwd: worktree });
    return;
  }
  await mustExec("git", ["fetch", "--prune", remote], { cwd: worktree });
  await mustExec("git", args, { cwd: worktree });
}

export async function headSha(worktree: string): Promise<string> {
  const result = await mustExec("git", ["rev-parse", "HEAD"], { cwd: worktree });
  return result.stdout.trim();
}

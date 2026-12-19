import type { GithubConfig } from "./config.ts";

const API = "https://api.github.com";
const TIMEOUT_MS = 30_000;

export interface PullRequest {
  url: string;
  number: number;
  /** The commit the PR's branch points at, as GitHub reports it. */
  headSha?: string;
  /** True when an open PR for the branch already existed. */
  reused: boolean;
}

export interface IssueRef {
  url: string;
  number: number;
  /** True when an open issue with the same title was updated instead of a new one opened. */
  updated: boolean;
}

async function call<T>(
  gh: GithubConfig,
  fetchFn: typeof fetch,
  method: string,
  path: string,
  body?: unknown,
  /** Statuses that are not errors: the call then returns undefined. */
  tolerate: readonly number[] = [],
): Promise<T> {
  const res = await fetchFn(`${API}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${gh.token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "dagshift-crew",
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (tolerate.includes(res.status)) return undefined as T;
  if (!res.ok) {
    const text = (await res.text()).slice(0, 300);
    throw new Error(`GitHub ${method} ${path} failed with ${res.status}: ${text}`);
  }
  // 204 No Content (for example after deleting a branch) has no body to read.
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

interface PullBody {
  html_url: string;
  number: number;
  head?: { sha?: string };
}

function headOf(pr: PullBody): { headSha?: string } {
  return pr.head?.sha ? { headSha: pr.head.sha } : {};
}

/** Open a PR for `branch` into `base`, unless an open one exists: a re-run never opens a second PR. */
export async function openOrReusePr(
  gh: GithubConfig,
  input: { branch: string; base: string; title: string; body: string },
  fetchFn: typeof fetch = fetch,
): Promise<PullRequest> {
  const owner = gh.repo.split("/")[0] ?? "";
  const query = new URLSearchParams({ state: "open", head: `${owner}:${input.branch}` });
  const open = await call<PullBody[]>(gh, fetchFn, "GET", `/repos/${gh.repo}/pulls?${query}`);
  const existing = open[0];
  if (existing) return { url: existing.html_url, number: existing.number, ...headOf(existing), reused: true };
  const created = await call<PullBody>(gh, fetchFn, "POST", `/repos/${gh.repo}/pulls`, {
    title: input.title,
    head: input.branch,
    base: input.base,
    body: input.body,
  });
  return { url: created.html_url, number: created.number, ...headOf(created), reused: false };
}

export interface WorkflowRun {
  id: number;
  name: string;
  /** queued, in_progress or completed. */
  status: string;
  /** success, failure, cancelled, ... once completed. */
  conclusion: string | null;
  url: string;
  startedAt: string | null;
  updatedAt: string | null;
}

interface RunBody {
  id?: number;
  name?: string;
  status?: string;
  conclusion?: string | null;
  html_url?: string;
  created_at?: string;
  run_started_at?: string;
  updated_at?: string;
}

/** GitHub Actions runs for one commit (all workflows). */
export async function workflowRunsForSha(gh: GithubConfig, sha: string, fetchFn: typeof fetch = fetch): Promise<WorkflowRun[]> {
  const query = new URLSearchParams({ head_sha: sha, per_page: "100" });
  const body = await call<{ workflow_runs?: RunBody[] }>(gh, fetchFn, "GET", `/repos/${gh.repo}/actions/runs?${query}`);
  return (body.workflow_runs ?? []).map((run) => ({
    id: run.id ?? 0,
    name: run.name ?? "",
    status: run.status ?? "",
    conclusion: run.conclusion ?? null,
    url: run.html_url ?? "",
    startedAt: run.run_started_at ?? run.created_at ?? null,
    updatedAt: run.updated_at ?? null,
  }));
}

export interface RunJob {
  name: string;
  conclusion: string | null;
  steps: { name: string; conclusion: string | null }[];
}

interface JobBody {
  name?: string;
  conclusion?: string | null;
  steps?: { name?: string; conclusion?: string | null }[];
}

/** The jobs (and their steps) of one workflow run. */
export async function jobsForRun(gh: GithubConfig, runId: number, fetchFn: typeof fetch = fetch): Promise<RunJob[]> {
  const body = await call<{ jobs?: JobBody[] }>(gh, fetchFn, "GET", `/repos/${gh.repo}/actions/runs/${runId}/jobs?per_page=100`);
  return (body.jobs ?? []).map((job) => ({
    name: job.name ?? "",
    conclusion: job.conclusion ?? null,
    steps: (job.steps ?? []).map((s) => ({ name: s.name ?? "", conclusion: s.conclusion ?? null })),
  }));
}

/** Change the title and/or body of a PR. Never touches its state: the crew does not merge or close. */
export async function updatePr(
  gh: GithubConfig,
  number: number,
  input: { title?: string; body?: string },
  fetchFn: typeof fetch = fetch,
): Promise<void> {
  const change: { title?: string; body?: string } = {};
  if (input.title !== undefined) change.title = input.title;
  if (input.body !== undefined) change.body = input.body;
  await call<PullBody>(gh, fetchFn, "PATCH", `/repos/${gh.repo}/pulls/${number}`, change);
}

export interface OpenPr {
  number: number;
  url: string;
  title: string;
  /** Name of the PR's head branch. */
  branch: string;
  /** True when the head branch lives in the same repository (not in a fork). */
  sameRepo: boolean;
}

interface OpenPrBody extends PullBody {
  title?: string;
  head?: { sha?: string; ref?: string; repo?: { full_name?: string } | null };
}

const PAGE_SIZE = 100;
const MAX_PAGES = 20;

/** Every open PR of the repository (all pages). */
export async function listOpenPrs(gh: GithubConfig, fetchFn: typeof fetch = fetch): Promise<OpenPr[]> {
  const found: OpenPr[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const query = new URLSearchParams({ state: "open", per_page: String(PAGE_SIZE), page: String(page) });
    const batch = await call<OpenPrBody[]>(gh, fetchFn, "GET", `/repos/${gh.repo}/pulls?${query}`);
    for (const pr of batch) {
      found.push({
        number: pr.number,
        url: pr.html_url,
        title: pr.title ?? "",
        branch: pr.head?.ref ?? "",
        sameRepo: (pr.head?.repo?.full_name ?? "").toLowerCase() === gh.repo.toLowerCase(),
      });
    }
    if (batch.length < PAGE_SIZE) break;
  }
  return found;
}

/** Close a PR without merging it. Only `dagshift reset` calls this. */
export async function closePr(gh: GithubConfig, number: number, fetchFn: typeof fetch = fetch): Promise<void> {
  await call<PullBody>(gh, fetchFn, "PATCH", `/repos/${gh.repo}/pulls/${number}`, { state: "closed" });
}

/** Delete a branch of the repository; a branch that is already gone is not an error. */
export async function deleteBranch(gh: GithubConfig, branch: string, fetchFn: typeof fetch = fetch): Promise<void> {
  const ref = branch.split("/").map(encodeURIComponent).join("/");
  await call<unknown>(gh, fetchFn, "DELETE", `/repos/${gh.repo}/git/refs/heads/${ref}`, undefined, [404, 422]);
}

/** Add a comment to a PR (PR comments live on the issues API). */
export async function commentOnPr(
  gh: GithubConfig,
  number: number,
  body: string,
  fetchFn: typeof fetch = fetch,
): Promise<void> {
  await call<unknown>(gh, fetchFn, "POST", `/repos/${gh.repo}/issues/${number}/comments`, { body });
}

/** The PR number at the end of a GitHub PR URL, or undefined. */
export function prNumberFromUrl(url: string | null | undefined): number | undefined {
  const match = /\/pull\/(\d+)(?:[/?#]|$)/.exec(url ?? "");
  return match?.[1] ? Number(match[1]) : undefined;
}

interface IssueBody extends PullBody {
  title: string;
  pull_request?: unknown;
}

/** Create an issue, or update the body of the open issue that already has this title. */
export async function upsertIssue(
  gh: GithubConfig,
  input: { title: string; body: string },
  fetchFn: typeof fetch = fetch,
): Promise<IssueRef> {
  const query = new URLSearchParams({ state: "open", per_page: "100" });
  const open = await call<IssueBody[]>(gh, fetchFn, "GET", `/repos/${gh.repo}/issues?${query}`);
  const existing = open.find((issue) => issue.pull_request === undefined && issue.title === input.title);
  if (existing) {
    const updated = await call<IssueBody>(gh, fetchFn, "PATCH", `/repos/${gh.repo}/issues/${existing.number}`, {
      body: input.body,
    });
    return { url: updated.html_url, number: updated.number, updated: true };
  }
  const created = await call<IssueBody>(gh, fetchFn, "POST", `/repos/${gh.repo}/issues`, input);
  return { url: created.html_url, number: created.number, updated: false };
}

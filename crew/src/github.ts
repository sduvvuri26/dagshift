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
  if (!res.ok) {
    const text = (await res.text()).slice(0, 300);
    throw new Error(`GitHub ${method} ${path} failed with ${res.status}: ${text}`);
  }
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

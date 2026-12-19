import type { GithubConfig } from "./config.ts";

const API = "https://api.github.com";
const TIMEOUT_MS = 30_000;

export interface PullRequest {
  url: string;
  number: number;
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
  if (existing) return { url: existing.html_url, number: existing.number, reused: true };
  const created = await call<PullBody>(gh, fetchFn, "POST", `/repos/${gh.repo}/pulls`, {
    title: input.title,
    head: input.branch,
    base: input.base,
    body: input.body,
  });
  return { url: created.html_url, number: created.number, reused: false };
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

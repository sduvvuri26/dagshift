import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import { cli } from "../src/cli.ts";
import { loadConfig } from "../src/config.ts";
import { exec } from "../src/exec.ts";
import { RESET_COMMENT, prefixedPrs, reset } from "../src/reset.ts";

const dirs: string[] = [];
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

interface Call {
  method: string;
  path: string;
  body: unknown;
}

function pr(number: number, ref: string, repo = "owner/shop"): Record<string, unknown> {
  return {
    number,
    html_url: `https://github.com/owner/shop/pull/${number}`,
    title: `PR ${number}`,
    head: { ref, repo: { full_name: repo } },
  };
}

/** Open PRs: two of the crew's, and four that must never be touched. */
const OPEN_PRS = [
  pr(1, "dagshift/a"),
  pr(2, "dagshift/b"),
  pr(3, "main"),
  pr(4, "feature/x"),
  pr(5, "dagshift-old/z"),
  pr(6, "dagshift/from-a-fork", "someone/shop"),
];

/** A fake GitHub: answers from `prs`, records every call, and fails the call that `failOn` ("METHOD /path") names. */
function fakeGithub(prs: unknown[] = OPEN_PRS, failOn?: string): { fetchFn: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    calls.push({
      method,
      path: decodeURIComponent(url.pathname),
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    });
    if (failOn !== undefined && `${method} ${url.pathname}` === failOn) {
      return new Response("denied", { status: failOn.startsWith("GET") ? 500 : 403 });
    }
    if (method === "GET") return new Response(JSON.stringify(url.searchParams.get("page") === "1" ? prs : []), { status: 200 });
    if (method === "DELETE") return new Response(null, { status: 204 });
    return new Response("{}", { status: 200 });
  }) as typeof fetch;
  return { fetchFn, calls };
}

const git = (cwd: string, ...args: string[]) =>
  exec("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd });

/** A repo with the crew's branches (one with a worktree), another branch, and a state directory full of crew files. */
async function setup(env: Record<string, string> = { GITHUB_TOKEN: "t", DAGSHIFT_GITHUB_REPO: "owner/shop" }) {
  const repo = mkdtempSync(join(tmpdir(), "dagshift-reset-"));
  dirs.push(repo);
  writeFileSync(join(repo, "README.md"), "x\n");
  await git(repo, "init", "-q", "-b", "main");
  await git(repo, "add", "-A");
  await git(repo, "commit", "-qm", "init");
  const state = join(repo, ".dagshift");
  mkdirSync(join(state, "worktrees"), { recursive: true });
  await git(repo, "worktree", "add", "-q", "-b", "dagshift/a", join(state, "worktrees", "a"));
  await git(repo, "branch", "dagshift/b");
  await git(repo, "branch", "feature/x");
  await git(repo, "branch", "dagshift-old/z");
  mkdirSync(join(state, "tasks"), { recursive: true });
  mkdirSync(join(state, "report"), { recursive: true });
  mkdirSync(join(state, "airflow-home"), { recursive: true });
  for (const file of ["crew.sqlite", "crew.sqlite-wal", "night.log", "tasks/a.pass1.md", "report/index.html", "airflow-home/keep"]) {
    writeFileSync(join(state, file), "x");
  }
  const config = loadConfig({ DAGSHIFT_REPO_DIR: repo, ...env });
  return { repo, state, config };
}

async function branches(repo: string): Promise<string[]> {
  const refs = await git(repo, "for-each-ref", "--format=%(refname:short)", "refs/heads");
  return refs.stdout.split("\n").filter((l) => l !== "").sort();
}

describe("prefixedPrs", () => {
  it("keeps only same-repo PRs whose head branch starts with the prefix", () => {
    const listed = OPEN_PRS.map((p) => {
      const head = p.head as { ref: string; repo: { full_name: string } };
      return {
        number: p.number as number,
        url: "",
        title: "",
        branch: head.ref,
        sameRepo: head.repo.full_name === "owner/shop",
      };
    });
    assert.deepEqual(prefixedPrs(listed, "dagshift/", "main").map((p) => p.number), [1, 2]);
    // Even a prefix that matches the base branch never selects it.
    assert.deepEqual(prefixedPrs(listed, "ma", "main").map((p) => p.number), []);
  });
});

describe("reset", () => {
  it("without --yes only prints what it would do, and changes nothing", async () => {
    const { repo, state, config } = await setup();
    const github = fakeGithub();
    const lines: string[] = [];
    const result = await reset(config, { yes: false, fetchFn: github.fetchFn, out: (l) => lines.push(l) });

    assert.equal(result.dryRun, true);
    assert.deepEqual(result.prs, [1, 2]);
    assert.ok(github.calls.every((c) => c.method === "GET"), "a dry run only reads from GitHub");
    assert.deepEqual(await branches(repo), ["dagshift-old/z", "dagshift/a", "dagshift/b", "feature/x", "main"]);
    for (const path of ["crew.sqlite", "crew.sqlite-wal", "night.log", "worktrees/a", "tasks", "report"]) {
      assert.ok(existsSync(join(state, path)), `${path} is still there`);
    }
    const text = lines.join("\n");
    assert.match(text, /dry run/);
    assert.match(text, /Would close PR #1 https:\/\/github\.com\/owner\/shop\/pull\/1 \(dagshift\/a\)/);
    assert.match(text, /Would close PR #2/);
    assert.match(text, /Would delete local branch dagshift\/a/);
    assert.match(text, /Would delete local branch dagshift\/b/);
    assert.doesNotMatch(text, /PR #[3456]/);
  });

  it("with --yes closes only the PRs from prefixed branches, and cleans up locally", async () => {
    const { repo, state, config } = await setup();
    const github = fakeGithub();
    const lines: string[] = [];
    const result = await reset(config, { yes: true, fetchFn: github.fetchFn, out: (l) => lines.push(l) });

    assert.equal(result.dryRun, false);
    assert.deepEqual(result.prs, [1, 2]);
    assert.deepEqual(result.remoteBranches, ["dagshift/a", "dagshift/b"]);

    const writes = github.calls.filter((c) => c.method !== "GET");
    assert.deepEqual(
      writes.map((c) => `${c.method} ${c.path}`),
      [
        "POST /repos/owner/shop/issues/1/comments",
        "PATCH /repos/owner/shop/pulls/1",
        "DELETE /repos/owner/shop/git/refs/heads/dagshift/a",
        "POST /repos/owner/shop/issues/2/comments",
        "PATCH /repos/owner/shop/pulls/2",
        "DELETE /repos/owner/shop/git/refs/heads/dagshift/b",
      ],
    );
    assert.deepEqual(writes[0]?.body, { body: RESET_COMMENT });
    assert.equal(RESET_COMMENT, "Closed by dagshift reset before a new run");
    assert.deepEqual(writes[1]?.body, { state: "closed" });
    assert.ok(writes.every((c) => !/pulls\/[3456]$|issues\/[3456]\/|heads\/(main|feature|dagshift-old)/.test(c.path)));
    assert.ok(writes.every((c) => c.method !== "PUT" && !c.path.endsWith("/merge")), "the crew never merges");
    assert.match(lines.join("\n"), /Closing PR #1 .*\(dagshift\/a\)/);

    // Local: the prefixed branches are gone, everything else stays.
    assert.deepEqual(await branches(repo), ["dagshift-old/z", "feature/x", "main"]);
    assert.ok(!(await git(repo, "worktree", "list")).stdout.includes("worktrees/a"));
    for (const path of ["crew.sqlite", "crew.sqlite-wal", "night.log", "worktrees", "tasks", "report"]) {
      assert.ok(!existsSync(join(state, path)), `${path} was removed`);
    }
    assert.ok(existsSync(join(state, "airflow-home", "keep")), "only the crew's own state is removed");
    assert.ok(existsSync(join(repo, "README.md")));
  });

  it("throws on a GitHub API error and leaves everything local untouched", async () => {
    const { repo, state, config } = await setup();
    const listing = fakeGithub(OPEN_PRS, "GET /repos/owner/shop/pulls");
    await assert.rejects(reset(config, { yes: true, fetchFn: listing.fetchFn }), /500/);

    const closing = fakeGithub(OPEN_PRS, "PATCH /repos/owner/shop/pulls/1");
    await assert.rejects(reset(config, { yes: true, fetchFn: closing.fetchFn }), /403/);
    assert.ok(closing.calls.every((c) => c.method !== "DELETE"), "a PR that failed to close keeps its branch");

    assert.deepEqual(await branches(repo), ["dagshift-old/z", "dagshift/a", "dagshift/b", "feature/x", "main"]);
    assert.ok(existsSync(join(state, "crew.sqlite")));
    assert.ok(existsSync(join(state, "worktrees", "a")));
  });

  it("only does the local part when GitHub is not configured", async () => {
    const { repo, config } = await setup({});
    const github = fakeGithub();
    const lines: string[] = [];
    const result = await reset(config, { yes: true, fetchFn: github.fetchFn, out: (l) => lines.push(l) });
    assert.equal(github.calls.length, 0);
    assert.deepEqual(result.prs, []);
    assert.match(lines.join("\n"), /GitHub is not configured/);
    assert.deepEqual(await branches(repo), ["dagshift-old/z", "feature/x", "main"]);
  });

  it("keeps the local branch that is checked out, and refuses an empty prefix", async () => {
    const { repo, config } = await setup({});
    await exec("git", ["worktree", "prune"], { cwd: repo });
    await git(repo, "checkout", "-q", "dagshift/b");
    const lines: string[] = [];
    await reset(config, { yes: true, out: (l) => lines.push(l) });
    assert.deepEqual(await branches(repo), ["dagshift-old/z", "dagshift/b", "feature/x", "main"]);
    assert.match(lines.join("\n"), /Keeping local branch dagshift\/b/);

    await assert.rejects(reset({ ...config, branchPrefix: "" }, { yes: true }), /empty/);
  });
});

describe("dagshift reset command", () => {
  it("rejects anything but --yes", async () => {
    const errors: string[] = [];
    const code = await cli(["reset", "--force"], { out: () => undefined, err: (l) => errors.push(l) });
    assert.equal(code, 2);
    assert.match(errors.join("\n"), /usage: dagshift reset \[--yes\]/);
  });
});

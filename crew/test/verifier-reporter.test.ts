import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { migrate } from "../src/agents/migrator.ts";
import { publish } from "../src/agents/reporter.ts";
import { NEEDS_PR_DETAIL, verify } from "../src/agents/verifier.ts";
import { loadConfig } from "../src/config.ts";
import { exec } from "../src/exec.ts";
import { openOrReusePr, prNumberFromUrl, upsertIssue } from "../src/github.ts";
import { Ledger } from "../src/ledger.ts";
import { scanAndGate } from "../src/sonar.ts";

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "dagshift-test-"));
  dirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

interface Call {
  method: string;
  url: string;
  body: unknown;
}

/** A fake fetch that answers from `answers` in order and records every call. */
function fakeFetch(answers: unknown[]): { fetchFn: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({
      method: init?.method ?? "GET",
      url: String(input),
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    });
    return new Response(JSON.stringify(answers.shift() ?? {}), { status: 200 });
  }) as typeof fetch;
  return { fetchFn, calls };
}

const gh = { token: "t", repo: "owner/shop" };

describe("openOrReusePr", () => {
  it("reuses an open PR for the branch instead of opening a second one", async () => {
    const { fetchFn, calls } = fakeFetch([[{ html_url: "https://github.com/owner/shop/pull/7", number: 7 }]]);
    const pr = await openOrReusePr(gh, { branch: "dagshift/a", base: "main", title: "t", body: "b" }, fetchFn);
    assert.deepEqual(pr, { url: "https://github.com/owner/shop/pull/7", number: 7, reused: true });
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.method, "GET");
    assert.match(calls[0]?.url ?? "", /head=owner%3Adagshift%2Fa/);
  });

  it("opens a PR when none is open", async () => {
    const { fetchFn, calls } = fakeFetch([[], { html_url: "https://github.com/owner/shop/pull/8", number: 8 }]);
    const pr = await openOrReusePr(gh, { branch: "dagshift/a", base: "main", title: "T", body: "B" }, fetchFn);
    assert.equal(pr.reused, false);
    assert.equal(pr.number, 8);
    assert.deepEqual(calls[1]?.body, { title: "T", head: "dagshift/a", base: "main", body: "B" });
  });

  it("throws on an HTTP error", async () => {
    const fetchFn = (async () => new Response("nope", { status: 401 })) as typeof fetch;
    await assert.rejects(openOrReusePr(gh, { branch: "b", base: "main", title: "t", body: "b" }, fetchFn), /401/);
  });
});

describe("upsertIssue", () => {
  it("updates an open issue with the same title and ignores PRs", async () => {
    const { fetchFn, calls } = fakeFetch([
      [
        { title: "Crew report", number: 1, html_url: "pr", pull_request: {} },
        { title: "Crew report", number: 2, html_url: "issue2" },
      ],
      { html_url: "issue2", number: 2 },
    ]);
    const issue = await upsertIssue(gh, { title: "Crew report", body: "new" }, fetchFn);
    assert.deepEqual(issue, { url: "issue2", number: 2, updated: true });
    assert.equal(calls[1]?.method, "PATCH");
  });

  it("creates one when no title matches", async () => {
    const { fetchFn, calls } = fakeFetch([[], { html_url: "issue3", number: 3 }]);
    const issue = await upsertIssue(gh, { title: "x", body: "y" }, fetchFn);
    assert.equal(issue.updated, false);
    assert.equal(calls[1]?.method, "POST");
  });
});

const sonarEnv = {
  SONAR_TOKEN: "s",
  SONAR_ORGANIZATION: "org",
  SONAR_PROJECT_KEY: "org_shop",
  SONAR_HOST_URL: "https://sonar.example",
};

/** A scanner stand-in that records its arguments in the file named by FAKE_SCANNER_ARGS and exits 0. */
function fakeScanner(): { argsFile: string; restore: () => void } {
  const dir = tempDir();
  const script = join(dir, "scanner.mjs");
  const argsFile = join(dir, "args.json");
  writeFileSync(script, 'import { writeFileSync } from "node:fs";\nwriteFileSync(process.env.FAKE_SCANNER_ARGS, JSON.stringify(process.argv.slice(2)));\n');
  const saved = { scanner: process.env.DAGSHIFT_SONAR_SCANNER, args: process.env.FAKE_SCANNER_ARGS };
  process.env.DAGSHIFT_SONAR_SCANNER = `${process.execPath} ${script}`;
  process.env.FAKE_SCANNER_ARGS = argsFile;
  const restore = () => {
    for (const [name, value] of [["DAGSHIFT_SONAR_SCANNER", saved.scanner], ["FAKE_SCANNER_ARGS", saved.args]] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
  return { argsFile, restore };
}

describe("scanAndGate", () => {
  it("is SKIPPED without Sonar configuration", async () => {
    const config = loadConfig({ DAGSHIFT_REPO_DIR: "/repo" });
    const result = await scanAndGate(config, "/repo", "dagshift/a", 5, "main");
    assert.equal(result.status, "SKIPPED");
  });

  it("scans as pull request 5 and queries the gate and issues by pullRequest", async () => {
    const scanner = fakeScanner();
    try {
      const config = loadConfig({ DAGSHIFT_REPO_DIR: "/repo", ...sonarEnv });
      const { fetchFn, calls } = fakeFetch([
        { projectStatus: { status: "ERROR", conditions: [{ status: "ERROR", metricKey: "new_violations", comparator: "GT", errorThreshold: "0", actualValue: "2" }] } },
        { issues: [{ rule: "python:S1481", severity: "MINOR", line: 4, message: "unused", component: "org_shop:dags/a.py" }] },
      ]);
      const result = await scanAndGate(config, tempDir(), "dagshift/a", 5, "develop", fetchFn);

      const args = JSON.parse(readFileSync(scanner.argsFile, "utf8")) as string[];
      assert.ok(args.includes("-Dsonar.pullrequest.key=5"));
      assert.ok(args.includes("-Dsonar.pullrequest.branch=dagshift/a"));
      assert.ok(args.includes("-Dsonar.pullrequest.base=develop"));
      assert.ok(!args.some((a) => a.startsWith("-Dsonar.branch.name")));

      assert.equal(calls.length, 2);
      const status = new URL(calls[0]?.url ?? "");
      assert.equal(status.pathname, "/api/qualitygates/project_status");
      assert.equal(status.searchParams.get("pullRequest"), "5");
      assert.equal(status.searchParams.get("projectKey"), "org_shop");
      assert.equal(status.searchParams.has("branch"), false);
      const issues = new URL(calls[1]?.url ?? "");
      assert.equal(issues.pathname, "/api/issues/search");
      assert.equal(issues.searchParams.get("pullRequest"), "5");
      assert.equal(issues.searchParams.has("branch"), false);

      assert.equal(result.status, "ERROR");
      assert.equal(new URL(result.url).searchParams.get("pullRequest"), "5");
      assert.equal(new URL(result.url).searchParams.has("branch"), false);
      assert.deepEqual(result.detail, ["new_violations GT 0 (actual 2)"]);
      assert.deepEqual(result.issues.map((i) => [i.rule, i.file]), [["python:S1481", "dags/a.py"]]);
    } finally {
      scanner.restore();
    }
  });

  it("is SCAN_FAILED when SonarQube has no status for the pull request", async () => {
    const scanner = fakeScanner();
    try {
      const config = loadConfig({ DAGSHIFT_REPO_DIR: "/repo", ...sonarEnv });
      const result = await scanAndGate(config, tempDir(), "dagshift/a", 5, "main", fakeFetch([{}]).fetchFn);
      assert.equal(result.status, "SCAN_FAILED");
    } finally {
      scanner.restore();
    }
  });
});

function ledgerWith(dagFile: string): Ledger {
  const ledger = new Ledger(join(tempDir(), "ledger.db"), { echo: false });
  ledger.upsertQueued(dagFile, 1, 8, { findingsBefore: JSON.stringify([{ check: "xcom", line: 3, message: "m" }]), ruffBefore: 2 });
  ledger.update(dagFile, { status: "running", passes: 3 });
  return ledger;
}

describe("publish", () => {
  const dagFile = "sample-dags/dags/25_db_session_in_task.py";

  it("parks with Tirion's NEEDS HUMAN sentence", async () => {
    const ledger = ledgerWith(dagFile);
    ledger.log("migrator", dagFile, "tirion-end", "completed (exit 0)", {
      summary: "I looked at it.\nNEEDS HUMAN: this DAG queries the metadata database directly.\nThanks",
    });
    const result = await publish(loadConfig({ DAGSHIFT_REPO_DIR: "/repo" }), ledger, dagFile, false);
    assert.equal(result.status, "parked");
    assert.equal(result.reason, "NEEDS HUMAN: this DAG queries the metadata database directly.");
    const row = ledger.dag(dagFile);
    assert.equal(row?.status, "parked");
    assert.equal(row?.park_reason, result.reason);
    assert.notEqual(row?.finished_at, null);
    ledger.close();
  });

  it("parks with the first remaining finding, else a quality-gate sentence", async () => {
    const config = loadConfig({ DAGSHIFT_REPO_DIR: "/repo" });
    const withFinding = ledgerWith(dagFile);
    withFinding.update(dagFile, { findings_after: JSON.stringify([{ check: "catchup", line: 6, message: "no catchup" }]) });
    assert.equal((await publish(config, withFinding, dagFile, false)).reason, "[catchup] line 6: no catchup");
    withFinding.close();

    const gateOnly = ledgerWith(dagFile);
    assert.equal(
      (await publish(config, gateOnly, dagFile, false)).reason,
      "quality gate still failing after 3 passes",
    );
    gateOnly.close();
  });

  it("marks a verified DAG ready on its local branch without GitHub", async () => {
    const ledger = ledgerWith(dagFile);
    const result = await publish(loadConfig({ DAGSHIFT_REPO_DIR: "/repo" }), ledger, dagFile, true);
    assert.equal(result.status, "ready");
    assert.equal(result.prUrl, undefined);
    assert.equal(ledger.dag(dagFile)?.branch, "dagshift/25_db_session_in_task");
    ledger.close();
  });

  it("opens a PR whose body says the crew merged nothing, and reuses it on a re-run", async () => {
    const config = loadConfig({
      DAGSHIFT_REPO_DIR: "/repo",
      GITHUB_TOKEN: "t",
      DAGSHIFT_GITHUB_REPO: "owner/shop",
    });
    const ledger = ledgerWith(dagFile);
    ledger.addCost(dagFile, 0.061728, 0.061728);
    const first = fakeFetch([[], { html_url: "https://github.com/owner/shop/pull/9", number: 9 }]);
    const opened = await publish(config, ledger, dagFile, true, first.fetchFn);
    assert.equal(opened.prUrl, "https://github.com/owner/shop/pull/9");
    const body = (first.calls[1]?.body as { body: string }).body;
    assert.match(body, /The crew merged nothing/);
    assert.match(body, /Ruff AIR301\/AIR302 findings: 2 before/);
    assert.match(body, /\[xcom\] line 3: m/);
    assert.match(body, /\$0\.0617 \(\$0\.0617 covered by the Claude plan\)/);
    assert.equal(ledger.dag(dagFile)?.pr_url, opened.prUrl);

    const second = fakeFetch([[{ html_url: "https://github.com/owner/shop/pull/9", number: 9 }]]);
    const again = await publish(config, ledger, dagFile, true, second.fetchFn);
    assert.equal(again.prUrl, opened.prUrl);
    // The reused PR is only looked up and refreshed (title and body): no second PR, no state change.
    assert.deepEqual(second.calls.map((c) => c.method), ["GET", "PATCH"]);
    assert.match(second.calls[1]?.url ?? "", /\/pulls\/9$/);
    assert.deepEqual(Object.keys(second.calls[1]?.body as object).sort(), ["body", "title"]);
    ledger.close();
  });

  it("comments the park reason on the PR and puts [needs human] in its title, without closing it", async () => {
    const config = loadConfig({ DAGSHIFT_REPO_DIR: "/repo", GITHUB_TOKEN: "t", DAGSHIFT_GITHUB_REPO: "owner/shop" });
    const ledger = ledgerWith(dagFile);
    ledger.update(dagFile, { pr_url: "https://github.com/owner/shop/pull/9" });
    ledger.log("migrator", dagFile, "tirion-end", "ok (exit 0)", { summary: "NEEDS HUMAN: queries the metadata database." });
    const { fetchFn, calls } = fakeFetch([{}, {}]);
    const result = await publish(config, ledger, dagFile, false, fetchFn);
    assert.equal(result.status, "parked");
    assert.equal(calls.length, 2);
    assert.equal(calls[0]?.method, "POST");
    assert.match(calls[0]?.url ?? "", /\/repos\/owner\/shop\/issues\/9\/comments$/);
    assert.match((calls[0]?.body as { body: string }).body, /NEEDS HUMAN: queries the metadata database\./);
    assert.equal(calls[1]?.method, "PATCH");
    assert.match(calls[1]?.url ?? "", /\/repos\/owner\/shop\/pulls\/9$/);
    assert.deepEqual(calls[1]?.body, { title: "[needs human] Migrate 25_db_session_in_task to Airflow 3" });
    assert.equal(ledger.dag(dagFile)?.status, "parked");
    ledger.close();
  });

  it("parks without any GitHub call when the DAG has no PR, and stays parked when GitHub fails", async () => {
    const config = loadConfig({ DAGSHIFT_REPO_DIR: "/repo", GITHUB_TOKEN: "t", DAGSHIFT_GITHUB_REPO: "owner/shop" });
    const noPr = ledgerWith(dagFile);
    const none = fakeFetch([]);
    await publish(config, noPr, dagFile, false, none.fetchFn);
    assert.equal(none.calls.length, 0);
    noPr.close();

    const failing = ledgerWith(dagFile);
    failing.update(dagFile, { pr_url: "https://github.com/owner/shop/pull/9" });
    const down = (async () => new Response("boom", { status: 500 })) as typeof fetch;
    const result = await publish(config, failing, dagFile, false, down);
    assert.equal(result.status, "parked");
    assert.equal(failing.dag(dagFile)?.status, "parked");
    assert.ok(failing.events().some((e) => e.kind === "pr-note-failed"));
    failing.close();
  });
});

describe("prNumberFromUrl", () => {
  it("reads the number from a PR URL", () => {
    assert.equal(prNumberFromUrl("https://github.com/owner/shop/pull/42"), 42);
    assert.equal(prNumberFromUrl("https://github.com/owner/shop/pull/42/files"), 42);
    assert.equal(prNumberFromUrl("https://github.com/owner/shop/issues/42"), undefined);
    assert.equal(prNumberFromUrl(null), undefined);
  });
});

const here = dirname(fileURLToPath(import.meta.url));
const python = process.env.DAGSHIFT_AIRFLOW3_PYTHON;

/** A repo with one DAG that Ruff's safe fixes alone migrate, a local bare "origin", and the migrated worktree. */
async function migratedRepo(): Promise<{ repo: string; dagFile: string }> {
  const repo = tempDir();
  const origin = tempDir();
  const name = "01_weather_ingest.py";
  const dagFile = `sample-dags/dags/${name}`;
  mkdirSync(join(repo, "sample-dags", "dags"), { recursive: true });
  copyFileSync(resolve(here, "..", "..", "sample-dags", "dags", name), join(repo, dagFile));
  writeFileSync(join(repo, ".gitignore"), ".dagshift/\n");
  const git = (cwd: string, ...args: string[]) =>
    exec("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd });
  await git(origin, "init", "-q", "--bare");
  await git(repo, "init", "-q", "-b", "main");
  await git(repo, "add", "-A");
  await git(repo, "commit", "-qm", "init");
  await git(repo, "remote", "add", "origin", origin);
  return { repo, dagFile };
}

describe("verify with pull request analysis", { skip: python ? false : "DAGSHIFT_AIRFLOW3_PYTHON is not set" }, () => {
  async function setup(extraEnv: Record<string, string>) {
    const { repo, dagFile } = await migratedRepo();
    const config = loadConfig({ DAGSHIFT_REPO_DIR: repo, DAGSHIFT_AIRFLOW3_PYTHON: python, ...extraEnv });
    const ledger = new Ledger(join(repo, ".dagshift", "ledger.db"), { echo: false });
    ledger.upsertQueued(dagFile, 1, 3);
    const pass = await migrate(config, ledger, dagFile);
    assert.equal(pass.remaining.length, 0, "Ruff alone should migrate this DAG");
    return { config, ledger, dagFile };
  }
  const github = { GITHUB_TOKEN: "t", DAGSHIFT_GITHUB_REPO: "owner/shop" };

  it("returns SKIPPED when Sonar is configured but GitHub is not", async () => {
    const { config, ledger, dagFile } = await setup(sonarEnv);
    const { fetchFn, calls } = fakeFetch([]);
    const result = await verify(config, ledger, dagFile, fetchFn);
    assert.equal(result.passed, true);
    assert.equal(result.gate?.status, "SKIPPED");
    assert.deepEqual(result.gate?.detail, [NEEDS_PR_DETAIL]);
    assert.equal(NEEDS_PR_DETAIL, "SonarQube free plan needs a pull request: set GITHUB_TOKEN and DAGSHIFT_GITHUB_REPO");
    assert.equal(calls.length, 0);
    assert.equal(ledger.dag(dagFile)?.pr_url, null);
    ledger.close();
  });

  it("opens the PR before scanning, stores it, and publish reuses it", async () => {
    const scanner = fakeScanner();
    try {
      const { config, ledger, dagFile } = await setup({ ...sonarEnv, ...github });
      const prUrl = "https://github.com/owner/shop/pull/11";
      const scan = fakeFetch([
        [],
        { html_url: prUrl, number: 11 },
        { projectStatus: { status: "OK", conditions: [] } },
        { issues: [] },
      ]);
      const result = await verify(config, ledger, dagFile, scan.fetchFn);
      assert.equal(result.passed, true);
      assert.equal(result.gate?.status, "OK");
      assert.deepEqual(scan.calls.map((c) => c.method), ["GET", "POST", "GET", "GET"]);
      assert.match(scan.calls[1]?.url ?? "", /\/repos\/owner\/shop\/pulls$/);
      assert.equal(new URL(scan.calls[2]?.url ?? "").searchParams.get("pullRequest"), "11");
      assert.equal(ledger.dag(dagFile)?.pr_url, prUrl);
      const args = JSON.parse(readFileSync(scanner.argsFile, "utf8")) as string[];
      assert.ok(args.includes("-Dsonar.pullrequest.key=11"));
      assert.ok(args.includes("-Dsonar.pullrequest.base=main"));
      assert.ok(args.includes(`-Dsonar.pullrequest.branch=${config.branchPrefix}01_weather_ingest`));

      const again = fakeFetch([[{ html_url: prUrl, number: 11 }]]);
      const published = await publish(config, ledger, dagFile, true, again.fetchFn);
      assert.equal(published.prUrl, prUrl);
      assert.deepEqual(again.calls.map((c) => c.method), ["GET", "PATCH"]);
      ledger.close();
    } finally {
      scanner.restore();
    }
  });

  it("throws on SCAN_FAILED instead of sending the DAG back to Tirion", async () => {
    const scanner = fakeScanner();
    try {
      const { config, ledger, dagFile } = await setup({ ...sonarEnv, ...github });
      const scan = fakeFetch([[], { html_url: "https://github.com/owner/shop/pull/11", number: 11 }, {}]);
      await assert.rejects(verify(config, ledger, dagFile, scan.fetchFn), /SonarQube scan failed for .*no project status/);
      assert.equal(JSON.parse(ledger.dag(dagFile)?.sonar ?? "{}").status, "SCAN_FAILED");
      assert.equal(ledger.getMeta(`feedback:${dagFile}`) ?? "", "");
      ledger.close();
    } finally {
      scanner.restore();
    }
  });
});

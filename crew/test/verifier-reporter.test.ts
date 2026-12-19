import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import { publish } from "../src/agents/reporter.ts";
import { loadConfig } from "../src/config.ts";
import { openOrReusePr, upsertIssue } from "../src/github.ts";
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

describe("scanAndGate", () => {
  it("is SKIPPED without Sonar configuration", async () => {
    const config = loadConfig({ DAGSHIFT_REPO_DIR: "/repo" });
    const result = await scanAndGate(config, "/repo", "dagshift/a");
    assert.equal(result.status, "SKIPPED");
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
    assert.equal(second.calls.length, 1);
    ledger.close();
  });
});

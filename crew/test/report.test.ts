import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import { loadConfig } from "../src/config.ts";
import { Ledger } from "../src/ledger.ts";
import { renderHtml, renderMarkdown, summarize, writeReport } from "../src/report.ts";

const dirs: string[] = [];
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const A = "sample-dags/dags/01_weather_ingest.py";
const B = "sample-dags/dags/25_db_session_in_task.py";
const C = "sample-dags/dags/03_cleanup_tmp.py";
const D = "sample-dags/dags/04_branch_by_weekday.py";

/** Two ready, one parked (with markup in its reason), one skipped, one queued; one crash and resume; one plan wait. */
function fixture(): Ledger {
  const ledger = new Ledger(":memory:", { echo: false });
  ledger.startSession();
  ledger.log("scout", null, "scouted", "5 DAGs");
  ledger.startSession(); // the first session never ended: killed, then a resume event
  ledger.upsertQueued(A, 1);
  ledger.upsertQueued(B, 2);
  ledger.upsertQueued(C, 3);
  ledger.upsertQueued(D, 4, null, { status: "skipped" });
  ledger.upsertQueued("sample-dags/dags/05_wait_for_file.py", 5);
  ledger.update(A, {
    status: "ready",
    started_at: "2026-01-01T01:00:00.000Z",
    finished_at: "2026-01-01T02:00:00.000Z",
    pr_url: "https://github.com/owner/shop/pull/7",
    passes: 2,
    ruff_before: 3,
    ruff_after: 0,
    findings_before: JSON.stringify([{ check: "removed_api", line: 4, message: "schedule_interval was removed" }]),
    sonar: JSON.stringify({ status: "OK", issues: [], url: "https://sonarcloud.io/dashboard?id=x", detail: [] }),
    diff: "diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-old <b>\n+new\n",
    tirion_cost_usd: 0.25,
  });
  ledger.update(C, { status: "ready", started_at: "2026-01-01T02:00:00.000Z", finished_at: "2026-01-01T03:00:00.000Z" });
  ledger.update(B, {
    status: "parked",
    started_at: "2026-01-01T03:00:00.000Z",
    finished_at: "2026-01-01T03:30:00.000Z",
    park_reason: "NEEDS HUMAN: the task calls <REST> and queries the metadata database",
    best_guess: "Use the <REST> API instead of session.query",
    tirion_cost_usd: 0.5,
  });
  ledger.log("migrator", A, "rate-limited", "plan usage limit reached", { waitMs: 600_000 });
  return ledger;
}

describe("summarize", () => {
  it("counts DAGs by status, sums cost and counts killed sessions", () => {
    const ledger = fixture();
    const s = summarize(ledger);
    assert.equal(s.total, 5);
    assert.equal(s.ready, 2);
    assert.equal(s.parked, 1);
    assert.equal(s.skipped, 1);
    assert.equal(s.pending, 1);
    assert.equal(s.crashes, 1);
    assert.ok(Math.abs(s.costUsd - 0.75) < 1e-9);
    assert.ok(s.hours >= 0 && s.hours < 0.1);
    ledger.close();
  });

  it("is all zeros for an empty ledger", () => {
    const ledger = new Ledger(":memory:", { echo: false });
    assert.deepEqual(summarize(ledger), { total: 0, ready: 0, parked: 0, skipped: 0, pending: 0, costUsd: 0, hours: 0, crashes: 0 });
    assert.ok(renderHtml(ledger).includes("0 of 0 DAGs ready to merge"));
    ledger.close();
  });
});

describe("renderHtml", () => {
  it("escapes values from the ledger", () => {
    const ledger = fixture();
    const html = renderHtml(ledger);
    assert.ok(html.includes("&lt;REST&gt;"));
    assert.ok(!html.includes("<REST>"));
    assert.ok(html.includes("-old &lt;b&gt;"));
    assert.ok(!html.includes("<b>old"));
    ledger.close();
  });

  it("does not turn a non-http PR url into a link", () => {
    const ledger = fixture();
    ledger.update(C, { pr_url: "javascript:alert(1)" });
    assert.ok(!renderHtml(ledger).includes("javascript:"));
    ledger.close();
  });

  it("is self-contained and shows the top line, tiles, cards and timeline", () => {
    const ledger = fixture();
    const html = renderHtml(ledger);
    assert.ok(html.includes("<strong>2 of 5 DAGs ready to merge</strong>, 1 need you, 1 skipped."));
    assert.ok(html.includes("prefers-color-scheme"));
    assert.ok(!/<script|<link|@import|url\(/i.test(html));
    assert.ok(html.includes("0</b><span>merges by the crew"));
    assert.ok(html.includes('href="https://github.com/owner/shop/pull/7"'));
    assert.ok(html.includes("Ruff AIR: 3 &rarr; 0"));
    assert.ok(html.includes("SonarQube gate: OK"));
    assert.ok(html.includes('href="https://sonarcloud.io/dashboard?id=x"'));
    assert.ok(html.includes('class="add"') && html.includes('class="del"'));
    assert.equal(html.match(/class="tl-mark"/g)?.length, 2, "one crash mark and one resume mark");
    assert.equal(html.match(/class="tl-wait"/g)?.length, 1);
    assert.ok(html.includes("tl-bar parked") && html.includes("tl-bar ready"));
    ledger.close();
  });

  it("shows only the first 160 diff lines", () => {
    const ledger = fixture();
    const lines = Array.from({ length: 200 }, (_, i) => `+line ${i}`).join("\n");
    ledger.update(A, { diff: lines });
    const html = renderHtml(ledger);
    assert.ok(html.includes("+line 159<"));
    assert.ok(!html.includes("+line 160<"));
    assert.ok(html.includes("40 more diff lines"));
    ledger.close();
  });
});

describe("renderMarkdown", () => {
  it("gives the top line and the two lists", () => {
    const ledger = fixture();
    const md = renderMarkdown(ledger);
    assert.ok(md.startsWith("**2 of 5 DAGs ready to merge**, 1 need you, 1 skipped."));
    assert.match(md, /## Needs you \(1\)\n\n- `25_db_session_in_task\.py`: NEEDS HUMAN: /);
    assert.match(md, /## Ready to merge \(2\)\n\n- \[`01_weather_ingest\.py`\]\(https:\/\/github\.com\/owner\/shop\/pull\/7\)/);
    assert.ok(md.includes("&lt;REST&gt;"));
    assert.ok(!md.includes("<REST>"));
    ledger.close();
  });
});

describe("renderMarkdown best guess", () => {
  it("leaves out the Best guess line when it is empty or the same as the park reason", () => {
    const ledger = fixture();
    assert.ok(renderMarkdown(ledger).includes("Best guess: Use the"), "a different guess is kept");
    ledger.update(B, { best_guess: "  NEEDS HUMAN: the task calls <REST> and\nqueries the metadata database " });
    assert.ok(!renderMarkdown(ledger).includes("Best guess"), "identical guess is dropped");
    ledger.update(B, { best_guess: "" });
    assert.ok(!renderMarkdown(ledger).includes("Best guess"), "empty guess is dropped");
    ledger.close();
  });
});

describe("writeReport", () => {
  it("writes index.html and summary.md under the state dir", () => {
    const stateDir = mkdtempSync(join(tmpdir(), "dagshift-report-"));
    dirs.push(stateDir);
    const ledger = fixture();
    const config = loadConfig({ DAGSHIFT_REPO_DIR: stateDir, DAGSHIFT_STATE_DIR: stateDir });
    const paths = writeReport(config, ledger);
    assert.equal(paths.html, join(stateDir, "report", "index.html"));
    assert.ok(readFileSync(paths.html, "utf8").startsWith("<!doctype html>"));
    assert.ok(readFileSync(paths.markdown, "utf8").includes("2 of 5 DAGs ready to merge"));
    ledger.close();
  });
});

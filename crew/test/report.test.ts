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
    ci: JSON.stringify({ status: "success", url: "https://github.com/owner/shop/actions/runs/1", durationMs: 120_000 }),
    official_path: "airflow-core/src/airflow/example_dags/weather.py",
    tirion_cost_usd: 0.25,
    tirion_covered_usd: 0.25,
  });
  ledger.update(C, { status: "ready", started_at: "2026-01-01T02:00:00.000Z", finished_at: "2026-01-01T03:00:00.000Z" });
  ledger.update(B, {
    status: "parked",
    started_at: "2026-01-01T03:00:00.000Z",
    finished_at: "2026-01-01T03:30:00.000Z",
    park_reason: "NEEDS HUMAN: the task calls <REST> and queries the metadata database",
    best_guess: "Use the <REST> API instead of session.query",
    tirion_cost_usd: 0.5,
    tirion_covered_usd: 0.5,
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

  it("orders headline, tiles, summary, Needs you, Ready to merge, timeline", () => {
    const ledger = fixture();
    const html = renderHtml(ledger);
    const at = [
      "<h1>",
      'class="tiles"',
      'class="summary"',
      "<h2>Needs you",
      "<h2>Ready to merge",
      "<h2>Night timeline",
    ].map((marker) => html.indexOf(marker));
    assert.ok(at.every((i) => i >= 0), `all sections present: ${at}`);
    assert.deepEqual([...at].sort((a, b) => a - b), at, "sections are in the requested order");
    ledger.close();
  });

  it("puts the PR chips in a collapsed details inside Ready to merge", () => {
    const ledger = fixture();
    const html = renderHtml(ledger);
    const details = html.indexOf('<details class="prs">');
    assert.ok(details > html.indexOf("<h2>Ready to merge"));
    assert.ok(details < html.indexOf("<h2>Night timeline"));
    assert.equal(html.match(/class="pill"/g)?.length, 1);
    assert.equal(html.indexOf('class="pill"') > details, true);
    assert.ok(html.includes("<summary>Pull requests (1)</summary>"));
    assert.ok(!html.includes('<details class="prs" open'), "collapsed by default");
    assert.ok(!html.includes('<ul class="pills">') || html.indexOf('<ul class="pills">') > details);
    ledger.close();
  });

  it("shows the stat tiles, with a plain-English summary", () => {
    const ledger = fixture();
    ledger.log("migrator", A, "provider-retry", "provider outage; waiting 1 min", { waitMs: 60_000 });
    ledger.log("migrator", A, "provider-retry", "provider outage; waiting 1 min", { waitMs: 60_000 });
    const html = renderHtml(ledger);
    assert.ok(html.includes("1</b><span>PR opened"));
    assert.ok(html.includes("1</b><span>SonarQube gate passed"));
    assert.ok(html.includes("1</b><span>CI run passed"));
    assert.ok(html.includes("2</b><span>provider outages survived"));
    assert.ok(html.includes("0</b><span>merges by the crew"));
    assert.ok(html.includes("$0.75</b><span>of plan usage, $0 extra"));
    assert.ok(html.includes("1</b><span>had an official Airflow 3 version to compare against"));
    assert.ok(html.includes("1</b><span>crash survived"));
    assert.ok(!html.includes("</b><span>Tirion cost"), "the old cost tile is gone");
    const summary = /<p class="summary">(.*?)<\/p>/s.exec(html)?.[1] ?? "";
    // The fixture's hours come from real timestamps: "<0.1" normally, "0.0" if everything lands in the same millisecond.
    assert.match(summary, /^Over (&lt;0\.1|0\.0) hours unattended, the crew went through 5 DAGs: 2 migrated/);
    assert.ok(summary.includes("1 needs a human decision and 1 was skipped"), summary);
    assert.ok(summary.includes("1 pull request and waited out 2 provider outages"), summary);
    assert.ok(summary.includes("never merges"), summary);
    assert.ok(summary.includes("1 DAG is still pending"), summary);
    assert.ok(!/<0\.1/.test(html), "no raw less-than from the hours text");
    ledger.update("sample-dags/dags/05_wait_for_file.py", { status: "skipped" });
    const done = /<p class="summary">(.*?)<\/p>/s.exec(renderHtml(ledger))?.[1] ?? "";
    assert.ok(done.includes('Start with "Needs you"') && !done.includes("pending"), done);
    ledger.close();
  });

  it("shows plan usage extra when the plan did not cover everything", () => {
    const ledger = fixture();
    ledger.update(B, { tirion_covered_usd: 0.25 });
    assert.ok(renderHtml(ledger).includes("$0.50</b><span>of plan usage, $0.25 extra"));
    ledger.close();
  });

  it("drops the crash tile at zero and the official tile without example DAGs", () => {
    const ledger = new Ledger(":memory:", { echo: false });
    ledger.startSession();
    ledger.endSession("done");
    ledger.upsertQueued(A, 1);
    const html = renderHtml(ledger);
    assert.ok(!/crash(es)? survived/.test(html));
    assert.ok(!html.includes("had an official Airflow 3 version"));
    assert.ok(html.includes("0</b><span>provider outages survived"));
    assert.ok(!html.includes('<details class="prs"'));
    ledger.close();
  });

  it("counts example DAGs without an official file in the tile label", () => {
    const ledger = fixture();
    ledger.update(C, { official_path: "" });
    assert.ok(renderHtml(ledger).includes("1</b><span>had an official Airflow 3 version to compare against (of 2 example DAGs)"));
    ledger.close();
  });

  it("strips NEEDS HUMAN from reasons and shows a badge instead", () => {
    const ledger = fixture();
    const html = renderHtml(ledger);
    assert.ok(!html.includes("NEEDS HUMAN"));
    assert.ok(html.includes('<span class="reason"><span class="badge">needs human</span>the task calls &lt;REST&gt; and queries'));
    ledger.update(B, { park_reason: "CI failed: test / SonarQube scan", best_guess: "" });
    const plain = renderHtml(ledger);
    assert.ok(!plain.includes('class="badge"'));
    assert.ok(plain.includes('<span class="reason">CI failed: test / SonarQube scan</span>'));
    ledger.close();
  });

  it("shortens crew errors to one sentence and keeps the raw text in a collapsed details", () => {
    const ledger = fixture();
    const raw =
      "crew error: Tirion failed on sample-dags/dags/x.py: fter 46s, 13 tool calls, 6 failed, session sess_1 warning: stopped early because the model did not produce a usable result after retrying. <b>";
    ledger.update(B, { park_reason: raw });
    const html = renderHtml(ledger);
    assert.ok(html.includes('<span class="reason">Tirion stopped without a usable fix after 46 s</span>'));
    const rawBlock = '<details class="raw"><summary>Raw error text</summary><p class="guess">' + "crew error: Tirion failed on sample-dags/dags/x.py: fter 46s";
    assert.ok(html.includes(rawBlock), "raw text sits in a collapsed details");
    assert.ok(!html.includes('<details class="raw" open'));
    assert.ok(html.includes("retrying. &lt;b&gt;</p></details>"), "raw text is escaped");
    assert.ok(!html.includes('<span class="reason">crew error'));

    ledger.update(B, { park_reason: "crew error: Tirion failed on x.py: failed, 1 file, did not produce a usable result after retrying." });
    assert.ok(renderHtml(ledger).includes('<span class="reason">Tirion stopped without a usable fix</span>'));
    ledger.update(B, { park_reason: "crew error: Tirion failed on x.py: exit 1" });
    assert.ok(renderHtml(ledger).includes('<span class="reason">Tirion failed on this file</span>'));
    ledger.update(B, { park_reason: "crew error: ENOSPC" });
    assert.ok(renderHtml(ledger).includes('<span class="reason">The crew hit an error on this file</span>'));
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

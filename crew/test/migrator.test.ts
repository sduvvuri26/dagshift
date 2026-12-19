import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  RATE_LIMIT_PATTERNS,
  classifyTirion,
  detectRateLimit,
  migrate,
  parseResetTime,
  parseTirionOutput,
  runTirion,
  taskPrompt,
  tirionEnvNames,
  waitMs,
} from "../src/agents/migrator.ts";
import { loadConfig } from "../src/config.ts";
import { exec } from "../src/exec.ts";
import { Ledger } from "../src/ledger.ts";

const here = dirname(fileURLToPath(import.meta.url));
const fake = join(here, "fake-tirion.mjs");
const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "dagshift-test-"));
  dirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const FAILED = JSON.stringify({
  schema_version: 1,
  outcome: { status: "failed" },
  exit_code: 1,
  exit_classification: "failure",
  tools: { calls: 0, successes: 0, errors: 0, denials: 0 },
  permissions: { mode: "fail-on-ask", auto_approved: 0, denied: 0 },
  usage: {},
  model_steps: 0,
  error: "Choose primary credentials in this Provider profile's Authentication settings",
});

const COMPLETED = JSON.stringify({
  schema_version: 1,
  outcome: { status: "completed" },
  exit_code: 0,
  exit_classification: "success",
  tools: { calls: 3, successes: 3, errors: 0, denials: 0 },
  permissions: { mode: "fail-on-ask", auto_approved: 0, denied: 0 },
  usage: {
    turn: { estimated_usd_micros: 420000, subscription_covered_usd_micros: 400000 },
    session: { estimated_usd_micros: 420000, subscription_covered_usd_micros: 400000 },
  },
  model_steps: 4,
  final_text: "Migrated the DAG.",
  session_id: "sess_abc",
});

describe("parseTirionOutput", () => {
  it("reads a completed object", () => {
    assert.deepEqual(parseTirionOutput(COMPLETED), {
      summary: "Migrated the DAG.",
      costUsd: 0.42,
      coveredUsd: 0.4,
      sessionId: "sess_abc",
      denied: 0,
      error: undefined,
    });
  });

  it("reads a failed object: the error becomes the summary, no cost", () => {
    const parsed = parseTirionOutput(`${FAILED}\n`);
    assert.equal(parsed.error, "Choose primary credentials in this Provider profile's Authentication settings");
    assert.equal(parsed.summary, parsed.error);
    assert.equal(parsed.costUsd, 0);
    assert.equal(parsed.sessionId, undefined);
    assert.equal(parsed.denied, 0);
  });

  it("counts denied permissions", () => {
    const obj = { ...JSON.parse(COMPLETED), permissions: { mode: "fail-on-ask", auto_approved: 0, denied: 2 } };
    assert.equal(parseTirionOutput(JSON.stringify(obj)).denied, 2);
  });

  it("turns plain text into the summary", () => {
    assert.deepEqual(parseTirionOutput("  something went wrong\n"), {
      summary: "something went wrong",
      costUsd: 0,
      coveredUsd: 0,
      sessionId: undefined,
      denied: 0,
      error: undefined,
    });
  });

  it("reads cost and plan-covered cost from usage.session in micro-dollars", () => {
    const usage = { estimated_usd_micros: 61728, subscription_covered_usd_micros: 61728 };
    const parsed = parseTirionOutput(JSON.stringify({ usage: { turn: usage, session: usage } }));
    assert.equal(parsed.costUsd, 0.061728);
    assert.equal(parsed.coveredUsd, 0.061728);
  });

  it("falls back to usage.turn when there is no session usage", () => {
    const usage = { estimated_usd_micros: 2_000_000, subscription_covered_usd_micros: 500_000 };
    const parsed = parseTirionOutput(JSON.stringify({ usage: { turn: usage } }));
    assert.equal(parsed.costUsd, 2);
    assert.equal(parsed.coveredUsd, 0.5);
  });

  it("finds the object after log noise", () => {
    assert.equal(parseTirionOutput(`warming up\n${COMPLETED}`).sessionId, "sess_abc");
  });
});

describe("taskPrompt", () => {
  const findings = [{ check: "xcom", line: 12, message: "pass task_ids" }];
  const text = taskPrompt("sample-dags/dags/16_x.py", findings, "Pass 1 left an xcom finding", 2);

  it("names the file, the findings and the feedback", () => {
    assert.match(text, /File to migrate: `sample-dags\/dags\/16_x\.py`/);
    assert.match(text, /- \[xcom\] line 12: pass task_ids/);
    assert.match(text, /Pass 1 left an xcom finding/);
    assert.match(text, /pass 2/);
  });

  it("states the rules", () => {
    for (const needle of [
      "only that file",
      "airflow.sdk",
      "airflow.providers.standard",
      "`schedule_interval` becomes `schedule`",
      "catchup",
      "task_ids",
      "TaskGroups",
      "Asset",
      "REST API",
      "no commits",
      "NEEDS HUMAN:",
    ]) {
      assert.ok(text.toLowerCase().includes(needle.toLowerCase()), `missing: ${needle}`);
    }
  });

  it("marks the first pass when there is no feedback", () => {
    assert.match(taskPrompt("a.py", [], "", 1), /first pass/);
  });
});

describe("usage limits", () => {
  it("matches limit wording case-insensitively", () => {
    for (const text of ["Claude AI USAGE LIMIT reached", "Rate limit exceeded", "limit reached", "Resets at 3pm"]) {
      assert.ok(
        RATE_LIMIT_PATTERNS.some((p) => p.test(text)),
        text,
      );
    }
    assert.equal(detectRateLimit("Choose primary credentials").limited, false);
  });

  it("parses reset times", () => {
    const now = new Date(2026, 11, 19, 10, 0, 0);
    assert.deepEqual(parseResetTime("limit reached, resets at 3pm", now), new Date(2026, 11, 19, 15, 0, 0));
    assert.deepEqual(parseResetTime("resets at 9am", now), new Date(2026, 11, 20, 9, 0, 0));
    assert.deepEqual(parseResetTime("resets in 2h 30m", now), new Date(2026, 11, 19, 12, 30, 0));
    assert.equal(parseResetTime("resets at 2026-12-19T15:00:00Z.", now)?.toISOString(), "2026-12-19T15:00:00.000Z");
    assert.equal(parseResetTime("rate limit", now), undefined);
  });

  it("waits 15 minutes when unknown and never more than 5 hours", () => {
    const now = new Date(2026, 11, 19, 10, 0, 0);
    assert.equal(waitMs(undefined, now), 15 * 60_000);
    assert.equal(waitMs(new Date(now.getTime() + 60 * 60_000), now), 60 * 60_000 + 30_000);
    assert.equal(waitMs(new Date(now.getTime() + 48 * 3600_000), now), 5 * 3600_000);
    assert.equal(waitMs(new Date(now.getTime() - 1000), now), 30_000);
  });
});

describe("classifyTirion", () => {
  const ok = parseTirionOutput(COMPLETED);
  const failed = parseTirionOutput(FAILED);
  const limited = parseTirionOutput(JSON.stringify({ ...JSON.parse(FAILED), error: "Usage limit reached. Resets at 3pm" }));

  it("maps results to statuses", () => {
    assert.equal(classifyTirion(0, false, ok).status, "ok");
    assert.equal(classifyTirion(143, false, ok).status, "timed_out");
    assert.equal(classifyTirion(1, true, failed).status, "timed_out");
    assert.equal(classifyTirion(1, false, { ...failed, denied: 1 }).status, "asked");
    assert.equal(classifyTirion(1, false, failed).status, "failed");
    assert.equal(classifyTirion(1, false, limited).status, "rate_limited");
    assert.ok(classifyTirion(1, false, limited).resetAt instanceof Date);
  });

  it("does not read limit wording in a successful run", () => {
    const text = parseTirionOutput(JSON.stringify({ ...JSON.parse(COMPLETED), final_text: "Fixed the rate limit handling" }));
    assert.equal(classifyTirion(0, false, text).status, "ok");
  });
});

function fakeConfig(repo: string) {
  return loadConfig({
    DAGSHIFT_REPO_DIR: repo,
    DAGSHIFT_AIRFLOW3_PYTHON: process.env.DAGSHIFT_AIRFLOW3_PYTHON,
    DAGSHIFT_TIRION_COMMAND: `${process.execPath} ${fake} --prompt @{task} --cd {worktree}`,
    DAGSHIFT_TIRION_TIMEOUT_SEC: "60",
  });
}

describe("USER and LOGNAME for Tirion", () => {
  it("always adds USER and LOGNAME to the names from DAGSHIFT_TIRION_ENV, without repeats", () => {
    assert.deepEqual(tirionEnvNames({}), ["USER", "LOGNAME"]);
    assert.deepEqual(tirionEnvNames({ DAGSHIFT_TIRION_ENV: " A_KEY, ,USER,B_KEY " }), ["USER", "LOGNAME", "A_KEY", "B_KEY"]);
  });

  it("reaches the Tirion process although the sandbox strips the environment", async () => {
    const worktree = tempDir();
    const script = join(tempDir(), "print-env.mjs");
    writeFileSync(
      script,
      'console.log(JSON.stringify({ final_text: `${process.env.USER}|${process.env.LOGNAME}|${process.env.DAGSHIFT_UNLISTED ?? "-"}` }));\n',
    );
    const taskFile = join(tempDir(), "t.md");
    writeFileSync(taskFile, "task");
    const config = loadConfig({
      DAGSHIFT_REPO_DIR: worktree,
      DAGSHIFT_TIRION_COMMAND: `${process.execPath} ${script}`,
      DAGSHIFT_TIRION_TIMEOUT_SEC: "60",
    });
    const saved = { USER: process.env.USER, LOGNAME: process.env.LOGNAME, DAGSHIFT_UNLISTED: process.env.DAGSHIFT_UNLISTED };
    process.env.DAGSHIFT_UNLISTED = "leaked";
    process.env.USER = "test-user";
    process.env.LOGNAME = "test-logname";
    try {
      const run = await runTirion(config, worktree, taskFile, "task");
      assert.equal(run.status, "ok", run.error);
      const [user, logname, unlisted] = run.summary.split("|");
      assert.equal(user, "test-user");
      assert.equal(logname, "test-logname");
      // Only the named variables are passed on.
      assert.equal(unlisted, "-");
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
});

describe("runTirion with the fake", () => {
  it("rewrites a DAG and reports ok", async () => {
    const worktree = tempDir();
    const stateDir = tempDir();
    writeFileSync(join(worktree, "d.py"), 'x = dict(schedule_interval="@daily")\n');
    const taskFile = join(stateDir, "t.md");
    const task = taskPrompt("d.py", [], "", 1);
    writeFileSync(taskFile, task);
    const config = { ...fakeConfig(worktree), stateDir };
    const run = await runTirion(config, worktree, taskFile, task);
    assert.equal(run.status, "ok", run.error);
    assert.equal(run.sessionId, "fake-session");
    assert.match(readFileSync(join(worktree, "d.py"), "utf8"), /schedule="@daily"/);
  });

  it("answers NEEDS HUMAN and changes nothing for metadata-DB DAGs", async () => {
    const worktree = tempDir();
    const original = "from airflow.utils.session import provide_session\nschedule_interval = 1\n";
    writeFileSync(join(worktree, "d.py"), original);
    const taskFile = join(tempDir(), "t.md");
    const task = taskPrompt("d.py", [], "", 1);
    writeFileSync(taskFile, task);
    const run = await runTirion(fakeConfig(worktree), worktree, taskFile, task);
    assert.match(run.summary, /^NEEDS HUMAN:/);
    assert.equal(readFileSync(join(worktree, "d.py"), "utf8"), original);
  });
});

const python = process.env.DAGSHIFT_AIRFLOW3_PYTHON;

describe("migrate with the fake", { skip: python ? false : "DAGSHIFT_AIRFLOW3_PYTHON is not set" }, () => {
  it("fixes with Ruff, waits out a usage limit, then lets the fake finish the pass", async () => {
    const repo = tempDir();
    const dags = join(repo, "sample-dags", "dags");
    mkdirSync(dags, { recursive: true });
    const name = "16_xcom_without_task_ids.py";
    const dagFile = `sample-dags/dags/${name}`;
    copyFileSync(resolve(here, "..", "..", "sample-dags", "dags", name), join(dags, name));
    const git = (...args: string[]) =>
      exec("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: repo });
    await git("init", "-q", "-b", "main");
    await git("add", "-A");
    await git("commit", "-qm", "init");

    const marker = join(tempDir(), "limit-marker");
    process.env.FAKE_TIRION_LIMIT_ONCE = marker;
    process.env.DAGSHIFT_TIRION_ENV = "FAKE_TIRION_LIMIT_ONCE";
    try {
      const config = fakeConfig(repo);
      const ledger = new Ledger(join(repo, ".dagshift", "ledger.db"), { echo: false });
      ledger.upsertQueued(dagFile, 1, 3);
      const sleeps: number[] = [];
      const result = await migrate(config, ledger, dagFile, {
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      });

      assert.equal(result.pass, 1);
      assert.equal(result.changed, true);
      assert.equal(result.tirion?.status, "ok");
      assert.ok(existsSync(marker));
      assert.equal(sleeps.length, 1);
      assert.ok(sleeps[0] !== undefined && sleeps[0] >= 30_000 && sleeps[0] <= 5 * 3600_000);
      assert.ok(ledger.events().some((e) => e.kind === "rate-limited"));
      assert.equal(ledger.events().filter((e) => e.kind === "tirion-start").length, 2);
      // The fake is weak: it cannot add task_ids, so the xcom finding remains.
      assert.ok(result.remaining.some((f) => f.check === "xcom"));
      const row = ledger.dag(dagFile);
      assert.equal(row?.passes, 1);
      assert.equal(row?.status, "running");
      assert.equal(row?.branch, "dagshift/16_xcom_without_task_ids");
      assert.ok(existsSync(join(config.stateDir, "tasks", "16_xcom_without_task_ids.pass1.md")));
      const migrated = readFileSync(join(config.stateDir, "worktrees", "16_xcom_without_task_ids", dagFile), "utf8");
      assert.match(migrated, /schedule=/);
      assert.doesNotMatch(migrated, /schedule_interval/);
      ledger.close();
    } finally {
      delete process.env.FAKE_TIRION_LIMIT_ONCE;
      delete process.env.DAGSHIFT_TIRION_ENV;
    }
  });
});

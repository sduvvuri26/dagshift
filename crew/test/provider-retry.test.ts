import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  classifyTirion,
  isProviderOutage,
  migrate,
  providerWaitMs,
} from "../src/agents/migrator.ts";
import type { TirionOutput } from "../src/agents/migrator.ts";
import { loadConfig } from "../src/config.ts";
import { main } from "../src/crew.ts";
import { exec } from "../src/exec.ts";
import { Ledger } from "../src/ledger.ts";

const here = dirname(fileURLToPath(import.meta.url));
const fake = join(here, "fake-tirion.mjs");
const python = process.env.DAGSHIFT_AIRFLOW3_PYTHON;
const MIN = 60_000;

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "dagshift-test-"));
  dirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function failed(error: string): TirionOutput {
  return { summary: "", costUsd: 0, coveredUsd: 0, sessionId: undefined, denied: 0, error };
}

describe("provider outage classification", () => {
  it("recognises the provider messages", () => {
    for (const text of [
      "provider stream failed: Claude Code stopped before it answered · try again",
      "Claude Code stopped before it answered",
      "the connection to the provider was lost",
      "overloaded_error: Overloaded",
      "API error 503 service unavailable",
      "502 Bad Gateway",
    ]) {
      assert.equal(isProviderOutage(text), true, text);
      assert.equal(classifyTirion(1, false, failed(text)).status, "provider_retry", text);
    }
  });

  it("keeps exit 75 (connection lost) as a provider retry, and other failures as failed", () => {
    assert.equal(classifyTirion(75, false, failed("")).status, "provider_retry");
    assert.equal(classifyTirion(1, false, failed("syntax error in the task")).status, "failed");
    assert.equal(classifyTirion(1, false, failed("listening on port 5030")).status, "failed");
    assert.equal(isProviderOutage("connection refused"), false);
  });

  it("does not read outage wording in a run that succeeded, nor override a usage limit", () => {
    const ok = { ...failed(""), error: undefined, summary: "Handled the 503 case" };
    assert.equal(classifyTirion(0, false, ok).status, "ok");
    assert.equal(classifyTirion(1, false, failed("Claude usage limit reached. Your limit resets at 3pm.")).status, "rate_limited");
  });
});

describe("providerWaitMs", () => {
  it("backs off 1, 2, 5, then 10 minutes, and gives up after 60 minutes in total", () => {
    const waits: number[] = [];
    let waited = 0;
    for (let attempt = 0; ; attempt++) {
      const ms = providerWaitMs(attempt, waited);
      if (ms === 0) break;
      waits.push(ms / MIN);
      waited += ms;
    }
    assert.deepEqual(waits, [1, 2, 5, 10, 10, 10, 10, 10, 2]);
    assert.equal(waited, 60 * MIN);
  });
});

describe("report", () => {
  it("draws provider waits in the grey waiting band, like plan usage limit waits", async () => {
    const { renderHtml } = await import("../src/report.ts");
    const ledger = new Ledger(":memory:", { echo: false });
    ledger.startSession();
    const file = "sample-dags/dags/01_weather_ingest.py";
    ledger.upsertQueued(file, 1);
    ledger.update(file, { status: "ready", started_at: "2026-01-01T01:00:00.000Z", finished_at: "2026-01-01T02:00:00.000Z" });
    ledger.log("migrator", file, "provider-retry", "provider outage; waiting 5 min", { waitMs: 5 * MIN });
    ledger.log("migrator", file, "rate-limited", "plan usage limit reached", { waitMs: 10 * MIN });
    const html = renderHtml(ledger);
    assert.match(html, /waiting on a plan usage limit or provider outage \(2\)/);
    assert.match(html, /title="provider outage: waited 5 min on 01_weather_ingest\.py"/);
    assert.match(html, /title="plan usage limit: waited 10 min/);
    ledger.close();
  });
});

/** A repo with git history and one DAG that Ruff alone cannot fix, so Tirion is needed. */
async function repoWith(names: string[]): Promise<string> {
  const repo = tempDir();
  const dags = join(repo, "sample-dags", "dags");
  mkdirSync(dags, { recursive: true });
  for (const name of names) copyFileSync(resolve(here, "fixtures", "dags", name), join(dags, name));
  writeFileSync(join(repo, ".gitignore"), ".dagshift/\n");
  const git = (...args: string[]) =>
    exec("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: repo });
  await git("init", "-q", "-b", "main");
  await git("add", "-A");
  await git("commit", "-qm", "init");
  return repo;
}

/** Point the fake Tirion at a fresh call counter; returns a function that undoes the environment changes. */
function fakeEnv(settings: Record<string, string>): () => void {
  const all: Record<string, string> = {
    FAKE_TIRION_COUNTER: join(tempDir(), "calls"),
    DAGSHIFT_TIRION_ENV: "FAKE_TIRION_COUNTER,FAKE_TIRION_STREAM_FAIL_TIMES,FAKE_TIRION_PLAIN_FAIL_TIMES",
    ...settings,
  };
  const saved = Object.fromEntries(Object.keys(all).map((k) => [k, process.env[k]]));
  Object.assign(process.env, all);
  return () => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

function fakeConfig(repo: string) {
  return loadConfig({
    DAGSHIFT_REPO_DIR: repo,
    DAGSHIFT_AIRFLOW3_PYTHON: python,
    DAGSHIFT_TIRION_COMMAND: `${process.execPath} ${fake} --prompt @{task} --cd {worktree}`,
    DAGSHIFT_TIRION_TIMEOUT_SEC: "60",
  });
}

const skip = python ? false : "DAGSHIFT_AIRFLOW3_PYTHON is not set";
const NEEDS_TIRION = "16_xcom_without_task_ids.py";

describe("migrate survives provider outages", { skip }, () => {
  it("waits 1, 2 and 5 minutes, runs Tirion again, and does not count the waits as passes", async () => {
    const restore = fakeEnv({ FAKE_TIRION_STREAM_FAIL_TIMES: "3" });
    try {
      const repo = await repoWith([NEEDS_TIRION]);
      const dagFile = `sample-dags/dags/${NEEDS_TIRION}`;
      const ledger = new Ledger(join(repo, ".dagshift", "ledger.db"), { echo: false });
      ledger.upsertQueued(dagFile, 1, 3);
      const sleeps: number[] = [];
      const result = await migrate(fakeConfig(repo), ledger, dagFile, {
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      });
      assert.deepEqual(sleeps, [1 * MIN, 2 * MIN, 5 * MIN]);
      assert.equal(result.tirion?.status, "ok");
      assert.equal(result.pass, 1);
      assert.equal(ledger.dag(dagFile)?.passes, 1);
      const retries = ledger.events().filter((e) => e.kind === "provider-retry");
      assert.equal(retries.length, 3);
      assert.deepEqual(retries.map((e) => (e.data as { waitMs: number }).waitMs), sleeps);
      assert.match(retries[0]?.message ?? "", /waiting 1 min/);
      assert.equal(ledger.events().filter((e) => e.kind === "tirion-start").length, 4);
      ledger.close();
    } finally {
      restore();
    }
  });

  it("gives up after 60 minutes in total and throws, so the crew sees a tool failure", async () => {
    const restore = fakeEnv({ FAKE_TIRION_STREAM_FAIL_TIMES: "1000" });
    try {
      const repo = await repoWith([NEEDS_TIRION]);
      const dagFile = `sample-dags/dags/${NEEDS_TIRION}`;
      const ledger = new Ledger(join(repo, ".dagshift", "ledger.db"), { echo: false });
      ledger.upsertQueued(dagFile, 1, 3);
      const sleeps: number[] = [];
      await assert.rejects(
        migrate(fakeConfig(repo), ledger, dagFile, {
          sleep: async (ms) => {
            sleeps.push(ms);
          },
        }),
        /provider was unavailable .* for 60 min: provider stream failed/,
      );
      assert.equal(
        sleeps.reduce((a, b) => a + b, 0),
        60 * MIN,
      );
      assert.deepEqual(sleeps.slice(0, 4), [1 * MIN, 2 * MIN, 5 * MIN, 10 * MIN]);
      assert.equal(ledger.dag(dagFile)?.passes, 0, "the waits are not failed passes");
      ledger.close();
    } finally {
      restore();
    }
  });
});

const THREE = ["03_cleanup_tmp.py", "04_branch_by_weekday.py", "07_email_on_failure.py"];

async function runNight(plainFails: number) {
  const restore = fakeEnv({ FAKE_TIRION_PLAIN_FAIL_TIMES: String(plainFails) });
  try {
    const repo = await repoWith(THREE);
    const sleeps: number[] = [];
    const code = await main({
      echo: false,
      installSignalHandlers: false,
      hooks: {
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      },
      env: {
        DAGSHIFT_REPO_DIR: repo,
        DAGSHIFT_AIRFLOW3_PYTHON: python,
        DAGSHIFT_TIRION_COMMAND: `${process.execPath} ${fake} --prompt @{task} --cd {worktree}`,
        DAGSHIFT_TIRION_TIMEOUT_SEC: "60",
      },
    });
    const ledger = new Ledger(join(repo, ".dagshift", "crew.sqlite"), { echo: false });
    return { code, sleeps, ledger };
  } finally {
    restore();
  }
}

describe("the crew cools down instead of halting", { skip }, () => {
  it("waits 10 minutes after 3 tool failures in a row, requeues those DAGs and carries on", async () => {
    const { code, sleeps, ledger } = await runNight(3);
    assert.equal(code, 0);
    assert.deepEqual(sleeps, [10 * MIN]);
    const cooldowns = ledger.events().filter((e) => e.kind === "cooldown");
    assert.equal(cooldowns.length, 1);
    assert.match(cooldowns[0]?.message ?? "", /waiting 10 min/);
    assert.equal(ledger.events().filter((e) => e.kind === "halted").length, 0);
    assert.equal(ledger.dags().length, 3);
    assert.ok(ledger.dags().every((d) => d.status === "ready" || d.status === "parked"), "every DAG finished");
    assert.equal(ledger.sessions().at(-1)?.end_reason, "done");
    ledger.close();
  });

  it("halts only after 6 cooldowns in a row with no DAG finishing", async () => {
    const { code, sleeps, ledger } = await runNight(1000);
    assert.equal(code, 1);
    assert.deepEqual(sleeps, Array.from({ length: 6 }, () => 10 * MIN));
    assert.equal(ledger.events().filter((e) => e.kind === "cooldown").length, 6);
    const halted = ledger.events().filter((e) => e.kind === "halted");
    assert.equal(halted.length, 1);
    assert.match(halted[0]?.message ?? "", /after 6 cooldowns/);
    assert.ok(ledger.dags().every((d) => d.status === "queued"), "the DAGs are requeued for the next run");
    assert.equal(ledger.sessions().at(-1)?.end_reason, "halted");
    ledger.close();
  });
});

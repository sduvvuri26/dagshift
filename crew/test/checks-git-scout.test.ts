import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { scoutAll } from "../src/agents/scout.ts";
import { formatFindings, riskScore } from "../src/checks.ts";
import { loadConfig } from "../src/config.ts";
import { exec } from "../src/exec.ts";
import { dagStem } from "../src/git.ts";
import { Ledger } from "../src/ledger.ts";

const here = dirname(fileURLToPath(import.meta.url));
const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "dagshift-test-"));
  dirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

describe("riskScore", () => {
  it("weights checks and orders risky DAGs higher", () => {
    const light = [{ check: "parse", line: 0, message: "x" }];
    const medium = [{ check: "context", line: 1, message: "x" }, { check: "xcom", line: 2, message: "y" }];
    const heavy = [{ check: "metadata_db", line: 1, message: "x" }];
    assert.equal(riskScore([]), 0);
    assert.equal(riskScore(light), 1);
    assert.equal(riskScore(medium), 6);
    assert.equal(riskScore(heavy), 8);
    assert.ok(riskScore(light) < riskScore(medium) && riskScore(medium) < riskScore(heavy));
  });

  it("scores each check at its weight, unknown checks at 1", () => {
    const weight = (check: string) => riskScore([{ check, line: 1, message: "" }]);
    assert.deepEqual(
      ["metadata_db", "checker", "context", "xcom", "removed_api", "dataset", "catchup", "parse", "ruff AIR301"].map(
        weight,
      ),
      [8, 5, 3, 3, 3, 2, 1, 1, 1],
    );
  });
});

describe("formatFindings", () => {
  it("prints one line per finding", () => {
    assert.equal(
      formatFindings([
        { check: "xcom", line: 13, message: "no task_ids" },
        { check: "catchup", line: 6, message: "no catchup" },
      ]),
      "- [xcom] line 13: no task_ids\n- [catchup] line 6: no catchup",
    );
  });

  it("prints (none) when empty", () => {
    assert.equal(formatFindings([]), "(none)");
  });
});

describe("dagStem", () => {
  it("drops the directory and .py, and replaces unsafe characters", () => {
    assert.equal(dagStem("sample-dags/dags/16_xcom_without_task_ids.py"), "16_xcom_without_task_ids");
    assert.equal(dagStem("weird name$.py"), "weird-name-");
  });
});

const python = process.env.DAGSHIFT_AIRFLOW3_PYTHON;

describe("scoutAll", { skip: python ? false : "DAGSHIFT_AIRFLOW3_PYTHON is not set" }, () => {
  it("ranks the least risky DAG first and the riskiest last", async () => {
    const repo = tempDir();
    const dags = join(repo, "sample-dags", "dags");
    mkdirSync(dags, { recursive: true });
    const source = resolve(here, "..", "..", "sample-dags", "dags");
    for (const name of ["01_weather_ingest.py", "16_xcom_without_task_ids.py", "25_db_session_in_task.py"]) {
      copyFileSync(join(source, name), join(dags, name));
    }
    await exec("git", ["init", "-q"], { cwd: repo });

    const config = loadConfig({ DAGSHIFT_REPO_DIR: repo, DAGSHIFT_AIRFLOW3_PYTHON: python });
    const ledger = new Ledger(join(repo, ".dagshift", "ledger.db"), { echo: false });
    await scoutAll(config, ledger);

    const rows = ledger.dags();
    assert.equal(rows.length, 3);
    assert.match(rows[0]?.dag_file ?? "", /01_weather_ingest\.py$/);
    assert.match(rows[2]?.dag_file ?? "", /25_db_session_in_task\.py$/);
    assert.deepEqual(
      rows.map((r) => r.rank),
      [1, 2, 3],
    );
    assert.ok(rows.every((r) => r.status === "queued"));
    assert.ok(rows.every((r) => Array.isArray(JSON.parse(r.findings_before ?? "null"))));
    assert.equal(ledger.events().filter((e) => e.kind === "scanned").length, 3);

    // A second scan keeps the queue.
    await scoutAll(config, ledger);
    assert.equal(ledger.dags().length, 3);
    assert.ok(ledger.events().some((e) => e.kind === "kept"));
    ledger.close();
  });
});

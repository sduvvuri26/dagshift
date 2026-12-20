import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";

import { dagFilesUnder, scoutAll } from "../src/agents/scout.ts";
import { buildPrBody } from "../src/agents/reporter.ts";
import { loadConfig } from "../src/config.ts";
import { exec } from "../src/exec.ts";
import { Ledger } from "../src/ledger.ts";
import { findOfficial, isAirflowExample, officialDiff } from "../src/official.ts";
import { renderHtml } from "../src/report.ts";

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "dagshift-test-"));
  dirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function put(root: string, relative: string, text = "# dag\n"): string {
  const path = join(root, relative);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  return path;
}

const OLD_DAG = 'from airflow import DAG\n\nwith DAG(dag_id="x", schedule_interval=None) as dag:\n    pass\n';

describe("dagFilesUnder", () => {
  it("finds .py files at any depth and skips private, hidden and non-Python files", () => {
    const root = tempDir();
    put(root, "01_a.py");
    put(root, "airflow_examples/example_b.py");
    put(root, "airflow_examples/deeper/example_c.py");
    put(root, "_helper.py");
    put(root, "airflow_examples/__init__.py");
    put(root, "__pycache__/x.py");
    put(root, ".hidden/y.py");
    put(root, "airflow_examples/README.md");
    assert.deepEqual(dagFilesUnder(root), [
      "01_a.py",
      "airflow_examples/deeper/example_c.py",
      "airflow_examples/example_b.py",
    ]);
  });
});

describe("official Airflow 3 file lookup", () => {
  const site = tempDir();
  const core = put(site, "airflow/example_dags/example_xcom.py");
  const assets = put(site, "airflow/example_dags/example_assets.py");
  const standard = put(site, "airflow/providers/standard/example_dags/example_latest_only.py");
  const both = put(site, "airflow/example_dags/example_sensors.py");
  put(site, "airflow/providers/standard/example_dags/example_sensors.py");

  it("only treats files under airflow_examples/ as examples", () => {
    assert.equal(isAirflowExample("sample-dags/dags/airflow_examples/example_xcom.py"), true);
    assert.equal(isAirflowExample("sample-dags/dags/01_weather_ingest.py"), false);
  });

  it("finds the same file name in airflow/example_dags and in the standard provider's example_dags", () => {
    assert.equal(findOfficial(site, "sample-dags/dags/airflow_examples/example_xcom.py"), core);
    assert.equal(findOfficial(site, "sample-dags/dags/airflow_examples/example_latest_only.py"), standard);
    assert.equal(findOfficial(site, "sample-dags/dags/airflow_examples/example_sensors.py"), both);
  });

  it("finds the asset version of a dataset example", () => {
    assert.equal(findOfficial(site, "sample-dags/dags/airflow_examples/example_datasets.py"), assets);
    assert.equal(findOfficial(site, "sample-dags/dags/airflow_examples/example_dataset_alias.py"), undefined);
  });

  it("finds nothing when Airflow 3 has no such example", () => {
    assert.equal(findOfficial(site, "sample-dags/dags/airflow_examples/example_subdag_operator.py"), undefined);
  });
});

describe("officialDiff", () => {
  it("is empty for identical files and a labelled unified diff otherwise", async () => {
    const dir = tempDir();
    const a = put(dir, "a.py", "x = 1\ny = 2\n");
    const same = put(dir, "same.py", "x = 1\ny = 2\n");
    const other = put(dir, "other.py", "x = 1\ny = 3\n");
    assert.equal(await officialDiff(a, same), "");
    const diff = await officialDiff(a, other);
    assert.match(diff, /^--- crew fix/m);
    assert.match(diff, /^\+\+\+ official Airflow 3/m);
    assert.match(diff, /^-y = 2$/m);
    assert.match(diff, /^\+y = 3$/m);
  });

  it("cuts a long diff to 150 lines and says how many were left out", async () => {
    const dir = tempDir();
    const a = put(dir, "a.py", Array.from({ length: 400 }, (_, i) => `a${i}\n`).join(""));
    const b = put(dir, "b.py", Array.from({ length: 400 }, (_, i) => `b${i}\n`).join(""));
    const lines = (await officialDiff(a, b)).split("\n");
    assert.equal(lines.length, 151);
    assert.match(lines[150] ?? "", /^\.\.\. \d+ more diff lines not shown$/);
  });
});

describe("PR body and morning report", () => {
  const dagFile = "sample-dags/dags/airflow_examples/example_xcom.py";

  function setup(official: string | null): { config: ReturnType<typeof loadConfig>; ledger: Ledger } {
    const stateDir = tempDir();
    const config = loadConfig({ DAGSHIFT_REPO_DIR: "/repo", DAGSHIFT_STATE_DIR: stateDir });
    put(stateDir, `worktrees/example_xcom/${dagFile}`, "x = 1\nschedule = None\n");
    const ledger = new Ledger(":memory:", { echo: false });
    ledger.upsertQueued(dagFile, 1);
    if (official !== null) ledger.update(dagFile, { official_path: official });
    return { config, ledger };
  }

  it("adds a collapsed comparison with the official file to the PR body, and the CI result", async () => {
    const site = tempDir();
    const official = put(site, "lib/python3.12/site-packages/airflow/example_dags/example_xcom.py", "x = 1\nschedule = '@daily'\n");
    const { config, ledger } = setup(official);
    const row = ledger.dag(dagFile);
    assert.ok(row);
    const body = await buildPrBody(config, row, { status: "success", url: "https://ci/run/1", durationMs: 300_000, detail: "" });
    assert.match(body, /<details>\n<summary>Compared with the official Airflow 3 version<\/summary>/);
    assert.match(body, /Official file: `airflow\/example_dags\/example_xcom\.py`/);
    assert.match(body, /^-schedule = None$/m);
    assert.match(body, /^\+schedule = '@daily'$/m);
    assert.match(body, /CI workflow: passed in 5 min \(\[run\]\(https:\/\/ci\/run\/1\)\)/);
    ledger.close();
  });

  it("has no comparison section when there is no official file, and says CI is pending without a result", async () => {
    const { config, ledger } = setup("");
    const row = ledger.dag(dagFile);
    assert.ok(row);
    const body = await buildPrBody(config, row);
    assert.doesNotMatch(body, /Compared with the official/);
    assert.match(body, /CI workflow: waiting for it to finish/);
    ledger.close();
  });

  it("shows official found / not found and CI status with duration for each DAG", () => {
    const ledger = new Ledger(":memory:", { echo: false });
    const found = "sample-dags/dags/airflow_examples/example_xcom.py";
    const missing = "sample-dags/dags/airflow_examples/example_subdag_operator.py";
    const plain = "sample-dags/dags/01_weather_ingest.py";
    for (const [i, file] of [found, missing, plain].entries()) ledger.upsertQueued(file, i + 1);
    ledger.update(found, {
      status: "ready",
      official_path: "/x/airflow/example_dags/example_xcom.py",
      pr_url: "https://github.com/owner/shop/pull/3",
      ci: JSON.stringify({ status: "success", url: "https://github.com/owner/shop/actions/runs/9", durationMs: 240_000, detail: "" }),
    });
    ledger.update(missing, {
      status: "parked",
      park_reason: "CI failed: test / Typecheck",
      official_path: "",
      pr_url: "https://github.com/owner/shop/pull/4",
      ci: JSON.stringify({ status: "failure", url: "javascript:alert(1)", durationMs: 90_000, detail: "CI failed: test / Typecheck" }),
    });
    ledger.update(plain, { status: "ready" });
    const html = renderHtml(ledger);
    assert.match(html, /official Airflow 3 version: found/);
    assert.match(html, /official Airflow 3 version: not found/);
    assert.match(html, /CI passed \(4 min\)/);
    assert.match(html, /CI failed \(2 min\)/);
    assert.doesNotMatch(html, /javascript:alert/);
    // A DAG that is not an Airflow example shows no official-version note.
    assert.equal(html.match(/official Airflow 3 version: /g)?.length, 3);
    ledger.close();
  });
});

const python = process.env.DAGSHIFT_AIRFLOW3_PYTHON;

describe("scoutAll finds DAGs recursively", { skip: python ? false : "DAGSHIFT_AIRFLOW3_PYTHON is not set" }, () => {
  it("queues DAGs in sub-folders and records the official Airflow 3 file of each example", async () => {
    const repo = tempDir();
    put(repo, "sample-dags/dags/01_top.py", OLD_DAG);
    put(repo, "sample-dags/dags/airflow_examples/example_xcom.py", OLD_DAG);
    put(repo, "sample-dags/dags/airflow_examples/example_datasets.py", OLD_DAG);
    put(repo, "sample-dags/dags/airflow_examples/example_subdag_operator.py", OLD_DAG);
    put(repo, "sample-dags/dags/_private.py", OLD_DAG);
    await exec("git", ["init", "-q"], { cwd: repo });

    const config = loadConfig({ DAGSHIFT_REPO_DIR: repo, DAGSHIFT_AIRFLOW3_PYTHON: python });
    const ledger = new Ledger(join(repo, ".dagshift", "ledger.db"), { echo: false });
    await scoutAll(config, ledger);

    const files = ledger.dags().map((d) => d.dag_file).sort();
    assert.deepEqual(files, [
      "sample-dags/dags/01_top.py",
      "sample-dags/dags/airflow_examples/example_datasets.py",
      "sample-dags/dags/airflow_examples/example_subdag_operator.py",
      "sample-dags/dags/airflow_examples/example_xcom.py",
    ]);
    const official = (name: string) => ledger.dag(`sample-dags/dags/${name}`)?.official_path;
    assert.equal(official("01_top.py"), null);
    assert.match(official("airflow_examples/example_xcom.py") ?? "", /airflow\/example_dags\/example_xcom\.py$/);
    // "dataset" in the Airflow 2 name becomes "asset" in Airflow 3.
    assert.match(official("airflow_examples/example_datasets.py") ?? "", /airflow\/example_dags\/example_assets\.py$/);
    assert.equal(official("airflow_examples/example_subdag_operator.py"), "");
    ledger.close();
  });
});

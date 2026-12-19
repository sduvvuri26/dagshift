import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { main } from "../src/crew.ts";
import { exec } from "../src/exec.ts";
import { Ledger } from "../src/ledger.ts";

const here = dirname(fileURLToPath(import.meta.url));
const fake = join(here, "fake-tirion.mjs");
const samples = resolve(here, "..", "..", "sample-dags", "dags");
const python = process.env.DAGSHIFT_AIRFLOW3_PYTHON;
const dirs: string[] = [];

after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

describe("crew end to end", { skip: python ? false : "DAGSHIFT_AIRFLOW3_PYTHON is not set" }, () => {
  it("migrates what it can, parks the metadata-DB DAG and never touches main", async () => {
    const repo = mkdtempSync(join(tmpdir(), "dagshift-e2e-"));
    dirs.push(repo);
    const dags = join(repo, "sample-dags", "dags");
    mkdirSync(dags, { recursive: true });
    const names = ["01_weather_ingest.py", "12_compare_with_yesterday.py", "25_db_session_in_task.py"];
    for (const name of names) copyFileSync(join(samples, name), join(dags, name));
    writeFileSync(join(repo, ".gitignore"), ".dagshift/\n");
    const git = (...args: string[]) =>
      exec("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: repo });
    await git("init", "-q", "-b", "main");
    await git("add", "-A");
    await git("commit", "-qm", "init");

    const code = await main({
      echo: false,
      installSignalHandlers: false,
      env: {
        DAGSHIFT_REPO_DIR: repo,
        DAGSHIFT_AIRFLOW3_PYTHON: python,
        DAGSHIFT_TIRION_COMMAND: `${process.execPath} ${fake} --prompt @{task} --cd {worktree}`,
        DAGSHIFT_TIRION_TIMEOUT_SEC: "120",
      },
    });
    assert.equal(code, 0);

    const ledger = new Ledger(join(repo, ".dagshift", "crew.sqlite"), { echo: false });
    const row = (name: string) => ledger.dag(`sample-dags/dags/${name}`);
    assert.equal(row(names[0] as string)?.status, "ready");
    assert.equal(row(names[1] as string)?.status, "ready");
    const parked = row(names[2] as string);
    assert.equal(parked?.status, "parked");
    assert.match(parked?.park_reason ?? "", /metadata database/i);
    assert.match(row(names[1] as string)?.diff ?? "", /macros\.ds_add/);
    assert.ok(ledger.events().some((e) => e.kind === "night-done"));
    assert.equal(ledger.sessions().at(-1)?.end_reason, "done");
    ledger.close();

    // The crew only ever writes to its own branches: main still holds the original DAG.
    const onMain = await exec("git", ["show", `main:sample-dags/dags/${names[0]}`], { cwd: repo });
    assert.equal(onMain.stdout, readFileSync(join(samples, names[0] as string), "utf8"));
  });
});

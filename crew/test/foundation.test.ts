import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import { loadConfig } from "../src/config.ts";
import { exec, fillCommand } from "../src/exec.ts";
import { Ledger } from "../src/ledger.ts";

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "dagshift-test-"));
  dirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

describe("fillCommand", () => {
  it("splits on whitespace and fills known placeholders", () => {
    const parts = fillCommand("tirion --prompt @{task} --cd {worktree} --timeout {timeout}", {
      task: "/tmp/t.md",
      worktree: "/tmp/my work tree",
      timeout: 900,
    });
    assert.deepEqual(parts, ["tirion", "--prompt", "@/tmp/t.md", "--cd", "/tmp/my work tree", "--timeout", "900"]);
  });

  it("leaves unknown placeholders as they are", () => {
    assert.deepEqual(fillCommand("run {known} {unknown}", { known: "x" }), ["run", "x", "{unknown}"]);
  });
});

describe("exec", () => {
  it("never throws for a missing program", async () => {
    const result = await exec("definitely-not-a-real-program-dagshift");
    assert.notEqual(result.code, 0);
    assert.equal(result.timedOut, false);
  });

  it("kills on timeout", async () => {
    const result = await exec(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { timeoutMs: 200 });
    assert.equal(result.timedOut, true);
    assert.equal(result.signal, "SIGKILL");
  });
});

describe("loadConfig", () => {
  it("applies defaults and leaves optional integrations undefined", () => {
    const config = loadConfig({ DAGSHIFT_REPO_DIR: "/repo" });
    assert.equal(config.repoDir, "/repo");
    assert.equal(config.stateDir, "/repo/.dagshift");
    assert.equal(config.maxFixPasses, 3);
    assert.equal(config.github, undefined);
    assert.equal(config.sonar, undefined);
  });
});

describe("Ledger", () => {
  it("nextDag returns a running DAG before queued ones, then queued by rank", () => {
    const ledger = new Ledger(join(tempDir(), "ledger.db"), { echo: false });
    ledger.upsertQueued("c.py", 3);
    ledger.upsertQueued("a.py", 1);
    ledger.upsertQueued("b.py", 2);
    assert.equal(ledger.nextDag()?.dag_file, "a.py");

    ledger.update("c.py", { status: "running" });
    assert.equal(ledger.nextDag()?.dag_file, "c.py");

    ledger.update("c.py", { status: "ready" });
    assert.equal(ledger.nextDag()?.dag_file, "a.py");
    assert.deepEqual(
      ledger.dags().map((d) => d.dag_file),
      ["a.py", "b.py", "c.py"],
    );
    ledger.close();
  });

  it("upsertQueued never overwrites an existing row", () => {
    const ledger = new Ledger(join(tempDir(), "ledger.db"), { echo: false });
    ledger.upsertQueued("a.py", 1);
    ledger.update("a.py", { status: "parked", park_reason: "too risky" });
    ledger.upsertQueued("a.py", 9);
    assert.equal(ledger.dag("a.py")?.status, "parked");
    assert.equal(ledger.dag("a.py")?.rank, 1);
    ledger.close();
  });

  it("upsertQueued stores findings_before, ruff_before and status, and transaction rolls back", () => {
    const ledger = new Ledger(join(tempDir(), "ledger.db"), { echo: false });
    ledger.upsertQueued("a.py", 1, 7, { findingsBefore: '[{"check":"xcom"}]', ruffBefore: 2 });
    ledger.upsertQueued("b.py", 2, 0, { status: "skipped", parkReason: "already Airflow 3 ready" });
    assert.equal(ledger.dag("a.py")?.findings_before, '[{"check":"xcom"}]');
    assert.equal(ledger.dag("a.py")?.ruff_before, 2);
    assert.equal(ledger.dag("a.py")?.risk, 7);
    assert.equal(ledger.dag("a.py")?.status, "queued");
    assert.equal(ledger.dag("b.py")?.status, "skipped");
    assert.equal(ledger.nextDag()?.dag_file, "a.py");

    assert.throws(() =>
      ledger.transaction(() => {
        ledger.upsertQueued("c.py", 3);
        throw new Error("boom");
      }),
    );
    assert.equal(ledger.dag("c.py"), undefined);
    ledger.close();
  });

  it("addCost accumulates", () => {
    const ledger = new Ledger(join(tempDir(), "ledger.db"), { echo: false });
    ledger.upsertQueued("a.py", 1);
    ledger.addCost("a.py", 0.25, 0.25);
    ledger.addCost("a.py", 0.5);
    assert.equal(ledger.dag("a.py")?.tirion_cost_usd, 0.75);
    assert.equal(ledger.dag("a.py")?.tirion_covered_usd, 0.25);
    ledger.close();
  });

  it("round-trips a checkpoint and clears it", () => {
    const ledger = new Ledger(join(tempDir(), "ledger.db"), { echo: false });
    const record = {
      dagFile: "a.py",
      workflowRunId: "run-1",
      superstep: 4,
      completed: ["scout", "migrate"],
      next: ["verify"],
      checkpoint: { state: { passes: 2 }, notes: ["x"] },
    };
    ledger.saveCheckpoint(record);
    assert.deepEqual(ledger.checkpoint("a.py"), record);

    ledger.saveCheckpoint({ ...record, superstep: 5 });
    assert.equal(ledger.checkpoint("a.py")?.superstep, 5);

    ledger.clearCheckpoint("a.py");
    assert.equal(ledger.checkpoint("a.py"), undefined);
    ledger.close();
  });

  it("marks a session closed without endSession as killed when the next session starts", () => {
    const path = join(tempDir(), "ledger.db");
    const first = new Ledger(path, { echo: false });
    const firstId = first.startSession();
    first.close();

    const second = new Ledger(path, { echo: false });
    const secondId = second.startSession();
    const sessions = second.sessions();
    assert.equal(sessions.length, 2);
    assert.equal(sessions[0]?.session_id, firstId);
    assert.equal(sessions[0]?.end_reason, "killed");
    assert.notEqual(sessions[0]?.ended_at, null);
    assert.equal(sessions[1]?.session_id, secondId);
    assert.equal(sessions[1]?.ended_at, null);
    assert.ok(second.events().some((e) => e.kind === "resume"));

    second.endSession("done");
    assert.equal(second.sessions()[1]?.end_reason, "done");
    second.close();
  });

  it("stores meta values", () => {
    const ledger = new Ledger(join(tempDir(), "ledger.db"), { echo: false });
    assert.equal(ledger.getMeta("k"), undefined);
    ledger.setMeta("k", "v1");
    ledger.setMeta("k", "v2");
    assert.equal(ledger.getMeta("k"), "v2");
    ledger.close();
  });
});

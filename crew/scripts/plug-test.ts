// Pull-the-plug test: SIGKILL the crew in the middle of the third Tirion run, start it again, and check that it
// resumes. Uses the stand-in Tirion (no tokens). Run from crew/:  node scripts/plug-test.ts
import { spawn } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { exec } from "../src/exec.ts";
import { Ledger } from "../src/ledger.ts";

const here = dirname(fileURLToPath(import.meta.url));
const crewDir = resolve(here, "..");
const repoRoot = resolve(crewDir, "..");
/** Exact copies of the sample DAGs: the crew's own PRs fix sample-dags/dags, which must not change this test. */
const fixtureDags = join(crewDir, "test", "fixtures", "dags");
const python = process.env.DAGSHIFT_AIRFLOW3_PYTHON ?? join(repoRoot, ".venv-af3", "bin", "python");
const airflowHome = process.env.AIRFLOW_HOME ?? join(repoRoot, ".dagshift", "airflow-home");
const TIMEOUT_MS = 25 * 60_000;
const DAG_COUNT = 8;

interface Exit {
  code: number | null;
  signal: NodeJS.Signals | null;
}

/** Start the crew in its own process group. With `killAtTirionStart` it is SIGKILLed on that Tirion start line. */
function runCrew(env: NodeJS.ProcessEnv, label: string, killAtTirionStart?: number): Promise<Exit> {
  return new Promise((resolveRun) => {
    const child = spawn(process.execPath, [join(crewDir, "src", "crew.ts")], {
      cwd: crewDir,
      env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const killGroup = () => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
      } catch {
        // already gone
      }
    };
    const watchdog = setTimeout(killGroup, TIMEOUT_MS);
    let starts = 0;
    let pending = "";
    const onLine = (line: string) => {
      console.log(`  [${label}] ${line}`);
      if (killAtTirionStart !== undefined && line.includes(" tirion-start: ") && ++starts === killAtTirionStart) {
        console.log(`  [${label}] >>> SIGKILL on tirion-start #${starts}`);
        killGroup();
      }
    };
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      pending += chunk;
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      lines.forEach(onLine);
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      for (const line of chunk.split("\n")) if (line.trim()) console.log(`  [${label}!] ${line}`);
    });
    child.on("close", (code, signal) => {
      clearTimeout(watchdog);
      if (pending) onLine(pending);
      resolveRun({ code, signal });
    });
  });
}

let failures = 0;
function report(ok: boolean, text: string): void {
  console.log(`${ok ? "PASS" : "FAIL"} ${text}`);
  if (!ok) failures += 1;
}

const repo = mkdtempSync(join(tmpdir(), "dagshift-plug-"));
mkdirSync(join(repo, "sample-dags", "dags"), { recursive: true });
for (let n = 1; n <= DAG_COUNT; n++) {
  const prefix = String(n).padStart(2, "0");
  const name = readdirSync(fixtureDags).find((f) => f.startsWith(`${prefix}_`));
  if (!name) throw new Error(`sample DAG ${prefix} not found`);
  copyFileSync(join(fixtureDags, name), join(repo, "sample-dags", "dags", name));
}
writeFileSync(join(repo, ".gitignore"), ".dagshift/\n");
const git = (...args: string[]) =>
  exec("git", ["-c", "user.name=plug", "-c", "user.email=plug@example.com", ...args], { cwd: repo });
await git("init", "-q", "-b", "main");
await git("add", "-A");
await git("commit", "-qm", "sample DAGs");
console.log(`throwaway repo: ${repo}`);

const env: NodeJS.ProcessEnv = {
  ...process.env,
  AIRFLOW_HOME: airflowHome,
  DAGSHIFT_REPO_DIR: repo,
  DAGSHIFT_AIRFLOW3_PYTHON: python,
  DAGSHIFT_TIRION_COMMAND: `${process.execPath} ${join(crewDir, "test", "fake-tirion.mjs")} --prompt @{task} --cd {worktree}`,
  DAGSHIFT_TIRION_TIMEOUT_SEC: "120",
  DAGSHIFT_TIRION_ENV: "FAKE_TIRION_SLEEP_SEC",
  FAKE_TIRION_SLEEP_SEC: "4",
};

console.log("== first run: killed on the third tirion-start");
const first = await runCrew(env, "crew-1", 3);
console.log(`first run ended: code=${first.code} signal=${first.signal}`);

const dbPath = join(repo, ".dagshift", "crew.sqlite");
const before = new Ledger(dbPath, { echo: false });
const finishedBefore = before
  .dags()
  .filter((d) => d.status === "ready" || d.status === "parked" || d.status === "skipped")
  .map((d) => d.dag_file);
const inFlight = before
  .dags()
  .filter((d) => d.status === "running")
  .map((d) => d.dag_file);
const firstSessionId = before.sessions()[0]?.session_id;
before.close();
console.log(`finished before the kill: ${finishedBefore.length}; in flight: ${inFlight.join(", ") || "none"}`);

console.log("== second run: resumes");
const second = await runCrew(env, "crew-2");

const after = new Ledger(dbPath, { echo: false });
const sessions = after.sessions();
const secondSessionId = sessions[1]?.session_id;
const events = after.events();
const secondEvents = events.filter((e) => e.session_id === secondSessionId);
const rows = after.dags();

report(second.code === 0, `second session exited 0 (code=${second.code}, signal=${second.signal})`);
report(
  sessions.length === 2 && sessions[0]?.session_id === firstSessionId && sessions[0]?.end_reason === "killed",
  `first session recorded as killed (${sessions.map((s) => s.end_reason ?? "open").join(", ")})`,
);
const reworked = secondEvents.filter((e) => e.dag_file !== null && finishedBefore.includes(e.dag_file));
report(reworked.length === 0, `DAGs finished before the kill were not worked on again (${finishedBefore.length} DAGs)`);
const resumed = inFlight.filter((file) => secondEvents.some((e) => e.kind === "resume-dag" && e.dag_file === file));
report(
  inFlight.length > 0 && resumed.length === inFlight.length,
  `the in-flight DAG logged a resume-dag line (${inFlight.join(", ") || "no DAG was in flight"})`,
);
const unfinished = rows.filter((d) => d.status === "queued" || d.status === "running");
report(
  rows.length === DAG_COUNT && unfinished.length === 0,
  `the whole queue finished (${rows.length} DAGs, ${unfinished.length} unfinished)`,
);
after.close();

if (failures === 0) rmSync(repo, { recursive: true, force: true });
else console.log(`kept ${repo} for inspection`);
process.exit(failures === 0 ? 0 : 1);

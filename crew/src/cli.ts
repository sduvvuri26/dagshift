#!/usr/bin/env -S node --no-warnings=ExperimentalWarning
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { checkDag, formatFindings } from "./checks.ts";
import { loadConfig } from "./config.ts";
import { main } from "./crew.ts";
import { Ledger } from "./ledger.ts";
import { summarize, writeReport } from "./report.ts";
import { reset } from "./reset.ts";
import { safeLog } from "./safe-log.ts";

export interface Output {
  out: (line: string) => void;
  err: (line: string) => void;
}

const HELP = `dagshift: migrate Airflow 2 DAGs to Airflow 3 overnight and report in the morning.

Usage:
  dagshift run                 Run the night: scan every DAG, migrate one at a time, open a PR per verified DAG.
  dagshift check <dag.py>      Check one DAG against Airflow 3. Exit 1 when it has problems.
  dagshift report              Rebuild <state dir>/report/index.html and summary.md from the ledger.
  dagshift status              Print the ledger: counts and one line per DAG.
  dagshift reset [--yes]       Prepare a clean re-run: close the crew's open PRs and delete their branches, delete the
                               local crew branches, prune worktrees and remove the crew state. Without --yes it only
                               prints what it would do.
  dagshift --version           Print the version.
  dagshift --help              Print this text.

Environment (all optional; see .env.example):
  DAGSHIFT_REPO_DIR              Git repository holding the DAGs (default: the current directory).
  DAGSHIFT_DAGS_SUBDIR           DAG folder inside the repository (default: sample-dags/dags).
  DAGSHIFT_STATE_DIR             Ledger, worktrees and report (default: <repo>/.dagshift).
  DAGSHIFT_AIRFLOW3_PYTHON       Python with Airflow 3 and Ruff installed (default: <repo>/.venv-af3/bin/python).
  DAGSHIFT_RUFF                  Ruff binary (default: next to the Airflow 3 Python, else on PATH).
  DAGSHIFT_TIRION_COMMAND        Command that runs Tirion; {task}, {worktree} and {timeout} are filled in.
  DAGSHIFT_TIRION_TIMEOUT_SEC    Time limit for one Tirion run (default: 900).
  DAGSHIFT_TIRION_ENV            Comma-separated names of extra variables to pass on to Tirion.
  DAGSHIFT_MAX_FIX_PASSES        Tirion passes per DAG before it is parked (default: 3).
  DAGSHIFT_BASE_BRANCH           Branch the PRs target (default: main).
  DAGSHIFT_BRANCH_PREFIX         Prefix of the crew's branches (default: dagshift/).
  DAGSHIFT_MAX_RUN_MINUTES       Stop starting new DAGs after this long; 0 means no limit (default: 0).
  DAGSHIFT_PAUSE_BETWEEN_DAGS_SEC  Pause between DAGs (default: 0).
  DAGSHIFT_GITHUB_REPO           owner/name; with GITHUB_TOKEN the crew opens PRs. Without them, branches stay local.
  GITHUB_TOKEN                   GitHub token that may open pull requests.
  SONAR_TOKEN                    SonarQube token; with the next two it enables the quality gate.
  SONAR_ORGANIZATION             SonarQube Cloud organization.
  SONAR_PROJECT_KEY              SonarQube project key.
  SONAR_HOST_URL                 SonarQube host (default: https://sonarcloud.io).
  DAGSHIFT_SONAR_SCANNER         Scanner command (default: npx --yes @sonar/scan).
`;

function version(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const pkg = JSON.parse(readFileSync(join(here, "..", "package.json"), "utf8")) as { version?: string };
  return pkg.version ?? "unknown";
}

function ledgerPath(stateDir: string): string {
  return join(stateDir, "crew.sqlite");
}

async function check(args: string[], io: Output): Promise<number> {
  const target = args[0];
  if (target === undefined || args.length > 1) {
    io.err("usage: dagshift check <dag.py>");
    return 2;
  }
  const file = resolve(target);
  if (!existsSync(file)) {
    io.err(`dagshift: no such file: ${safeLog(target)}`);
    return 2;
  }
  const config = loadConfig();
  if (!existsSync(config.airflow3Python)) {
    io.err(`dagshift: Airflow 3 Python not found at ${safeLog(config.airflow3Python)}; set DAGSHIFT_AIRFLOW3_PYTHON`);
    return 2;
  }
  const result = await checkDag(config.airflow3Python, file, dirname(file));
  if (result.passed) {
    io.out(`${safeLog(target)}: ok under Airflow ${safeLog(result.airflow ?? "3")}`);
    return 0;
  }
  io.out(`${safeLog(target)}: ${result.findings.length} problem(s) under Airflow ${safeLog(result.airflow ?? "3")}`);
  // Finding messages come from the checked file and the tools: print each on one safe line.
  for (const line of formatFindings(result.findings).split("\n")) io.out(safeLog(line));
  return 1;
}

function openLedger(io: Output): { config: ReturnType<typeof loadConfig>; ledger: Ledger } | undefined {
  const config = loadConfig();
  const path = ledgerPath(config.stateDir);
  if (!existsSync(path)) {
    io.err(`dagshift: no ledger at ${safeLog(path)}; run \`dagshift run\` first`);
    return undefined;
  }
  return { config, ledger: new Ledger(path, { echo: false }) };
}

function report(io: Output): number {
  const opened = openLedger(io);
  if (!opened) return 2;
  try {
    const paths = writeReport(opened.config, opened.ledger);
    io.out(`wrote ${safeLog(paths.html)}`);
    io.out(`wrote ${safeLog(paths.markdown)}`);
    return 0;
  } finally {
    opened.ledger.close();
  }
}

function status(io: Output): number {
  const opened = openLedger(io);
  if (!opened) return 2;
  const { ledger } = opened;
  try {
    const s = summarize(ledger);
    io.out(
      `${s.total} DAGs: ${s.ready} ready, ${s.parked} parked, ${s.skipped} skipped, ${s.pending} pending; ` +
        `${s.hours.toFixed(1)} h, ${s.crashes} crash(es), Tirion cost $${s.costUsd.toFixed(4)}`,
    );
    for (const dag of ledger.dags()) {
      const note = dag.status === "parked" ? ` (${safeLog(dag.park_reason ?? "").trim()})` : "";
      io.out(`  ${dag.status.padEnd(8)} ${safeLog(dag.dag_file)}${dag.pr_url ? ` ${safeLog(dag.pr_url)}` : ""}${note}`);
    }
    return 0;
  } finally {
    ledger.close();
  }
}

async function resetCommand(args: string[], io: Output): Promise<number> {
  if (args.some((arg) => arg !== "--yes")) {
    io.err("usage: dagshift reset [--yes]");
    return 2;
  }
  try {
    // The plan names PR titles and branches that come from GitHub: print each line safely.
    await reset(loadConfig(), { yes: args.includes("--yes"), out: (line) => io.out(safeLog(line)) });
    return 0;
  } catch (err) {
    io.err(`dagshift: reset failed: ${safeLog(err)}`);
    return 1;
  }
}

function consoleOutput(): Output {
  return { out: console.log, err: console.error };
}

/** Run the command line; returns the process exit code. */
export async function cli(argv: string[], io: Output = consoleOutput()): Promise<number> {
  const [command, ...rest] = argv;
  switch (command) {
    case undefined:
    case "help":
    case "--help":
    case "-h":
      io.out(HELP);
      return command === undefined ? 2 : 0;
    case "--version":
    case "-v":
    case "version":
      io.out(version());
      return 0;
    case "run":
      return main();
    case "check":
      return check(rest, io);
    case "report":
      return report(io);
    case "status":
      return status(io);
    case "reset":
      return resetCommand(rest, io);
    default:
      io.err(`dagshift: unknown command "${safeLog(command)}"\n\n${HELP}`);
      return 2;
  }
}

// Run only as a program, also when started through the symlink npm makes for the bin entry.
const entry = process.argv[1];
if (entry && realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url))) {
  process.exitCode = await cli(process.argv.slice(2));
}

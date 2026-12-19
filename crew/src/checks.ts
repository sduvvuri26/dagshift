import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { exec } from "./exec.ts";

export interface Finding {
  check: string;
  line: number;
  message: string;
}

export interface CheckResult {
  passed: boolean;
  findings: Finding[];
  ruffCount: number;
  airflow: string | undefined;
}

const VERIFY_DAG = join(dirname(fileURLToPath(import.meta.url)), "..", "python", "verify_dag.py");
const RESULT_MARKER = "@@RESULT@@";
const RUFF_ARGS = ["check", "--preview", "--select", "AIR301,AIR302", "--no-cache"];
const WEIGHTS: Record<string, number> = {
  metadata_db: 8,
  checker: 5,
  context: 3,
  xcom: 3,
  removed_api: 3,
  dataset: 2,
  catchup: 1,
  parse: 1,
};

/** DAGSHIFT_RUFF, else `ruff` next to the Airflow 3 Python, else `ruff` on PATH. */
export function ruffBinary(python?: string): string {
  const fromEnv = process.env.DAGSHIFT_RUFF?.trim();
  if (fromEnv) return fromEnv;
  if (python) {
    const sibling = join(dirname(python), "ruff");
    if (existsSync(sibling)) return sibling;
  }
  return "ruff";
}

interface RuffJson {
  code: string | null;
  message: string;
  location?: { row?: number };
}

function parseRuff(stdout: string): Finding[] {
  try {
    const parsed: unknown = JSON.parse(stdout);
    if (!Array.isArray(parsed)) return [];
    return (parsed as RuffJson[]).map((item) => ({
      check: `ruff ${item.code ?? "unknown"}`,
      line: item.location?.row ?? 0,
      message: item.message,
    }));
  } catch {
    return [];
  }
}

async function runRuff(extra: string[], file: string, cwd: string, python?: string): Promise<Finding[]> {
  const result = await exec(ruffBinary(python), [...RUFF_ARGS, "--output-format", "json", ...extra, file], { cwd });
  const findings = parseRuff(result.stdout);
  if (findings.length === 0 && result.code !== 0 && result.code !== 1 && result.stdout.trim() === "") {
    const detail = result.stderr.trim().split("\n").slice(-3).join(" | ");
    return [{ check: "checker", line: 0, message: `ruff failed (exit ${result.code}): ${detail}` }];
  }
  return findings;
}

export function ruffFindings(file: string, cwd: string, python?: string): Promise<Finding[]> {
  return runRuff([], file, cwd, python);
}

/** Apply ruff's safe fixes only; returns the findings that remain. */
export function ruffSafeFix(file: string, cwd: string, python?: string): Promise<Finding[]> {
  return runRuff(["--fix"], file, cwd, python);
}

interface Airflow3Result {
  findings: Finding[];
  airflow: string | undefined;
}

export async function airflow3Run(python: string, file: string, cwd: string): Promise<Airflow3Result> {
  const result = await exec(python, ["-I", VERIFY_DAG, file], { cwd, timeoutMs: 180_000 });
  const line = result.stdout.split("\n").find((l) => l.startsWith(RESULT_MARKER));
  if (line) {
    try {
      const parsed = JSON.parse(line.slice(RESULT_MARKER.length)) as { airflow?: string; findings?: Finding[] };
      return { findings: parsed.findings ?? [], airflow: parsed.airflow };
    } catch {
      // fall through to the checker finding below
    }
  }
  const tail = result.stderr.trim().slice(-1000) || result.stdout.trim().slice(-1000);
  const why = result.timedOut ? "timed out" : `exit ${result.code}`;
  return {
    findings: [{ check: "checker", line: 0, message: `no ${RESULT_MARKER} line from verify_dag.py (${why}): ${tail}` }],
    airflow: undefined,
  };
}

export async function airflow3Findings(python: string, file: string, cwd: string): Promise<Finding[]> {
  return (await airflow3Run(python, file, cwd)).findings;
}

export async function checkDag(python: string, file: string, cwd: string): Promise<CheckResult> {
  const [airflow, ruff] = await Promise.all([airflow3Run(python, file, cwd), ruffFindings(file, cwd, python)]);
  const findings = [...airflow.findings, ...ruff].sort((a, b) => a.line - b.line);
  return { passed: findings.length === 0, findings, ruffCount: ruff.length, airflow: airflow.airflow };
}

export function riskScore(findings: Finding[]): number {
  return findings.reduce((sum, f) => sum + (WEIGHTS[f.check] ?? 1), 0);
}

export function formatFindings(findings: Finding[]): string {
  if (findings.length === 0) return "(none)";
  return findings.map((f) => `- [${f.check}] line ${f.line}: ${f.message}`).join("\n");
}

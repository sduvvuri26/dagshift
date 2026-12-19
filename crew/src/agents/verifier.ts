import { checkDag, formatFindings } from "../checks.ts";
import type { Finding } from "../checks.ts";
import type { CrewConfig } from "../config.ts";
import { branchFor, diffFromBase, ensureWorktree, pushBranch } from "../git.ts";
import type { Ledger } from "../ledger.ts";
import { scanAndGate } from "../sonar.ts";
import type { GateResult } from "../sonar.ts";

const AGENT = "verifier";

export interface VerifyResult {
  passed: boolean;
  findings: Finding[];
  gate: GateResult | undefined;
}

export function feedbackKey(dagFile: string): string {
  return `feedback:${dagFile}`;
}

function gateFeedback(gate: GateResult): string {
  const lines = [`The SonarQube quality gate is ${gate.status}.`];
  for (const d of gate.detail) lines.push(`- failed condition: ${d}`);
  for (const i of gate.issues) lines.push(`- [${i.severity} ${i.rule}] ${i.file} line ${i.line}: ${i.message}`);
  return lines.join("\n");
}

/** Re-check a migrated DAG with the Airflow 3 checker and Ruff, then (if configured) the SonarQube gate. */
export async function verify(
  config: CrewConfig,
  ledger: Ledger,
  dagFile: string,
  fetchFn: typeof fetch = fetch,
): Promise<VerifyResult> {
  const worktree = await ensureWorktree(config, dagFile);
  const branch = branchFor(config, dagFile);
  const check = await checkDag(config.airflow3Python, dagFile, worktree);
  ledger.update(dagFile, {
    findings_after: JSON.stringify(check.findings),
    ruff_after: check.ruffCount,
    diff: await diffFromBase(config, worktree),
  });

  if (!check.passed) {
    ledger.setMeta(feedbackKey(dagFile), `Remaining findings:\n${formatFindings(check.findings)}`);
    ledger.log(AGENT, dagFile, "verify", `failed: ${check.findings.length} finding(s) remain`);
    return { passed: false, findings: check.findings, gate: undefined };
  }

  if (config.github || config.sonar) await pushBranch(worktree, branch);
  const gate = await scanAndGate(config, worktree, branch, fetchFn);
  ledger.update(dagFile, { sonar: JSON.stringify(gate) });

  if (gate.status !== "OK" && gate.status !== "SKIPPED") {
    ledger.setMeta(feedbackKey(dagFile), gateFeedback(gate));
    ledger.log(AGENT, dagFile, "verify", `quality gate ${gate.status}`, { issues: gate.issues.length });
    return { passed: false, findings: [], gate };
  }

  ledger.setMeta(feedbackKey(dagFile), "");
  ledger.log(AGENT, dagFile, "verify", `passed (quality gate ${gate.status})`);
  return { passed: true, findings: [], gate };
}

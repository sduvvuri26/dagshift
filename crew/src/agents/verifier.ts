import { checkDag, formatFindings } from "../checks.ts";
import type { Finding } from "../checks.ts";
import type { CrewConfig } from "../config.ts";
import { branchFor, diffFromBase, ensureWorktree, pushBranch } from "../git.ts";
import { openOrReusePr } from "../github.ts";
import type { Ledger } from "../ledger.ts";
import { buildPrBody, prTitle } from "./reporter.ts";
import { scanAndGate } from "../sonar.ts";
import type { GateResult } from "../sonar.ts";

const AGENT = "verifier";
export const NEEDS_PR_DETAIL = "SonarQube free plan needs a pull request: set GITHUB_TOKEN and DAGSHIFT_GITHUB_REPO";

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

  let gate: GateResult;
  if (config.sonar && !config.github) {
    // SonarQube Cloud's free plan only analyses pull requests, and a PR needs GitHub.
    gate = { status: "SKIPPED", issues: [], url: "", detail: [NEEDS_PR_DETAIL] };
  } else if (config.sonar && config.github) {
    await pushBranch(worktree, branch);
    // Open (or reuse) the PR before scanning: the scan is analysed as that pull request. Publish reuses it.
    const row = ledger.dag(dagFile);
    if (!row) throw new Error(`${dagFile} is not in the ledger`);
    const pr = await openOrReusePr(
      config.github,
      { branch, base: config.baseBranch, title: prTitle(dagFile), body: await buildPrBody(config, row) },
      fetchFn,
    );
    ledger.update(dagFile, { pr_url: pr.url });
    ledger.log(AGENT, dagFile, "pr", `${pr.reused ? "reused" : "opened"} PR ${pr.url} for the SonarQube scan`);
    gate = await scanAndGate(config, worktree, branch, pr.number, config.baseBranch, fetchFn);
  } else {
    if (config.github) await pushBranch(worktree, branch);
    gate = await scanAndGate(config, worktree, branch, 0, config.baseBranch, fetchFn);
  }
  ledger.update(dagFile, { sonar: JSON.stringify(gate) });

  if (gate.status === "SCAN_FAILED") {
    // A scanner or SonarQube problem says nothing about the DAG: fail the step so the crew's tool-failure halt sees it.
    const why = gate.detail.join("; ") || "no detail";
    ledger.log(AGENT, dagFile, "verify", `SonarQube scan failed: ${why}`.slice(0, 1000));
    throw new Error(`SonarQube scan failed for ${dagFile}: ${why}`.slice(0, 1000));
  }

  if (gate.status !== "OK" && gate.status !== "SKIPPED") {
    ledger.setMeta(feedbackKey(dagFile), gateFeedback(gate));
    ledger.log(AGENT, dagFile, "verify", `quality gate ${gate.status}`, { issues: gate.issues.length });
    return { passed: false, findings: [], gate };
  }

  ledger.setMeta(feedbackKey(dagFile), "");
  ledger.log(AGENT, dagFile, "verify", `passed (quality gate ${gate.status})`);
  return { passed: true, findings: [], gate };
}

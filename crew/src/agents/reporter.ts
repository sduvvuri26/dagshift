import type { Finding } from "../checks.ts";
import { formatFindings } from "../checks.ts";
import type { CrewConfig } from "../config.ts";
import { dagStem } from "../git.ts";
import { branchFor } from "../git.ts";
import { commentOnPr, openOrReusePr, prNumberFromUrl, updatePr } from "../github.ts";
import type { DagRow, Ledger } from "../ledger.ts";
import type { GateResult } from "../sonar.ts";

const AGENT = "reporter";

export interface PublishResult {
  status: "ready" | "parked";
  prUrl: string | undefined;
  branch: string | undefined;
  reason: string | undefined;
}

function parseJson<T>(text: string | null, fallback: T): T {
  if (!text) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

/** The last `NEEDS HUMAN:` sentence Tirion gave for this DAG, if any. */
function needsHuman(ledger: Ledger, dagFile: string): string | undefined {
  const ends = ledger.events({ dagFile }).filter((e) => e.kind === "tirion-end");
  for (const event of ends.reverse()) {
    const summary = (event.data as { summary?: string } | null)?.summary ?? "";
    const match = /NEEDS HUMAN:[^\n]*/.exec(summary);
    if (match) return match[0].trim();
  }
  return undefined;
}

function oneSentence(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export function parkReason(ledger: Ledger, dagFile: string): string {
  const human = needsHuman(ledger, dagFile);
  if (human) return oneSentence(human);
  const row = ledger.dag(dagFile);
  const remaining = parseJson<Finding[]>(row?.findings_after ?? null, []);
  const first = remaining[0];
  if (first) return oneSentence(`[${first.check}] line ${first.line}: ${first.message}`);
  return `quality gate still failing after ${row?.passes ?? 0} passes`;
}

export const NEEDS_HUMAN_PREFIX = "[needs human] ";

export function prTitle(dagFile: string): string {
  return `Migrate ${dagStem(dagFile)} to Airflow 3`;
}

function money(usd: number): string {
  return `$${usd.toFixed(4)}`;
}

export function prBody(row: DagRow): string {
  const before = parseJson<Finding[]>(row.findings_before, []);
  const gate = parseJson<GateResult | undefined>(row.sonar, undefined);
  const gateLine = !gate
    ? "not run"
    : gate.status === "SKIPPED"
      ? "skipped (SonarQube not configured)"
      : `${gate.status}${gate.url ? ` ([report](${gate.url}))` : ""}`;
  const cost = `${money(row.tirion_cost_usd)}` +
    (row.tirion_covered_usd > 0 ? ` (${money(row.tirion_covered_usd)} covered by the Claude plan)` : "");
  return [
    `Automated Airflow 2 to Airflow 3 migration of \`${row.dag_file}\`, prepared by the DAGshift crew.`,
    "",
    "## What was broken under Airflow 3",
    formatFindings(before),
    "",
    "## Evidence",
    "- Airflow 3 parse and checker: passes with no findings",
    `- Ruff AIR301/AIR302 findings: ${row.ruff_before ?? "?"} before, ${row.ruff_after ?? "?"} after`,
    `- SonarQube quality gate: ${gateLine}`,
    `- Passes: ${row.passes}`,
    `- Tirion cost: ${cost}`,
    "",
    "**The crew merged nothing.** A human must review this PR and decide whether to merge it.",
    "",
  ].join("\n");
}

/**
 * When a parked DAG already has a PR (the verifier opens it before the SonarQube scan), say why on the PR: a comment
 * with the reason and a "[needs human] " title prefix. Never merges or closes. The park itself is already saved, so a
 * GitHub failure here is logged instead of thrown.
 */
async function markPrNeedsHuman(
  config: CrewConfig,
  ledger: Ledger,
  dagFile: string,
  reason: string,
  fetchFn: typeof fetch,
): Promise<void> {
  const number = prNumberFromUrl(ledger.dag(dagFile)?.pr_url);
  if (!config.github || number === undefined) return;
  try {
    await commentOnPr(config.github, number, `Parked by the DAGshift crew: this DAG needs a human.\n\n${reason}`, fetchFn);
    await updatePr(config.github, number, { title: `${NEEDS_HUMAN_PREFIX}${prTitle(dagFile)}` }, fetchFn);
    ledger.log(AGENT, dagFile, "pr-parked", `commented on PR #${number} and marked it [needs human]`);
  } catch (err) {
    ledger.log(AGENT, dagFile, "pr-note-failed", err instanceof Error ? err.message : String(err));
  }
}

/** Park an unverified DAG with a one-sentence reason; open or reuse a PR for a verified one. Never merges. */
export async function publish(
  config: CrewConfig,
  ledger: Ledger,
  dagFile: string,
  verified: boolean,
  fetchFn: typeof fetch = fetch,
): Promise<PublishResult> {
  const finished_at = new Date().toISOString();
  const branch = branchFor(config, dagFile);

  if (!verified) {
    const reason = parkReason(ledger, dagFile);
    ledger.update(dagFile, { status: "parked", park_reason: reason, finished_at });
    ledger.log(AGENT, dagFile, "parked", reason);
    await markPrNeedsHuman(config, ledger, dagFile, reason, fetchFn);
    return { status: "parked", prUrl: undefined, branch, reason };
  }

  if (!config.github) {
    ledger.update(dagFile, { status: "ready", branch, finished_at });
    ledger.log(AGENT, dagFile, "ready", `ready on local branch ${branch} (GitHub not configured)`);
    return { status: "ready", prUrl: undefined, branch, reason: undefined };
  }

  const row = ledger.dag(dagFile);
  if (!row) throw new Error(`${dagFile} is not in the ledger`);
  const pr = await openOrReusePr(
    config.github,
    {
      branch,
      base: config.baseBranch,
      title: prTitle(dagFile),
      body: prBody(row),
    },
    fetchFn,
  );
  // The verifier opened this PR before the scan, so its body and title are stale: refresh them with the evidence.
  if (pr.reused) await updatePr(config.github, pr.number, { title: prTitle(dagFile), body: prBody(row) }, fetchFn);
  ledger.update(dagFile, { status: "ready", branch, pr_url: pr.url, finished_at });
  ledger.log(AGENT, dagFile, "ready", `${pr.reused ? "reused" : "opened"} PR ${pr.url}`);
  return { status: "ready", prUrl: pr.url, branch, reason: undefined };
}

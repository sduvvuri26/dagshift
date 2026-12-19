import { join } from "node:path";

import type { Finding } from "../checks.ts";
import { formatFindings } from "../checks.ts";
import { CI_WORKFLOW, waitForCi } from "../ci.ts";
import type { CiOptions, CiResult } from "../ci.ts";
import type { CrewConfig } from "../config.ts";
import { dagStem } from "../git.ts";
import { branchFor, worktreeFor } from "../git.ts";
import { commentOnPr, openOrReusePr, prNumberFromUrl, updatePr } from "../github.ts";
import type { DagRow, Ledger } from "../ledger.ts";
import { officialDiff } from "../official.ts";
import type { GateResult } from "../sonar.ts";

const AGENT = "reporter";

/** Why a verified DAG that touches the Airflow metadata database is still parked. */
export const METADATA_DB_REASON = "touches the Airflow metadata database: a person must approve the replacement approach";

export interface PublishResult {
  status: "ready" | "parked";
  prUrl: string | undefined;
  branch: string | undefined;
  reason: string | undefined;
}

/** Test hooks for the CI wait (clock, sleep, poll interval, time limit). */
export type PublishOptions = Pick<CiOptions, "sleep" | "now" | "pollMs" | "timeoutMs">;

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

/** True when the scout found a metadata-database finding for this DAG: a person must always approve the fix. */
export function touchesMetadataDb(row: DagRow | undefined): boolean {
  return parseJson<Finding[]>(row?.findings_before ?? null, []).some((f) => f.check === "metadata_db");
}

export const NEEDS_HUMAN_PREFIX = "[needs human] ";

export function prTitle(dagFile: string): string {
  return `Migrate ${dagStem(dagFile)} to Airflow 3`;
}

function money(usd: number): string {
  return `$${usd.toFixed(4)}`;
}

function length(ms: number): string {
  const seconds = Math.round(ms / 1000);
  return seconds < 120 ? `${seconds} s` : `${Math.round(seconds / 60)} min`;
}

/** The "Compared with the official Airflow 3 version" section, or undefined when the DAG has no official file. */
async function officialSection(config: CrewConfig, row: DagRow): Promise<string | undefined> {
  if (!row.official_path) return undefined;
  const crewFile = join(worktreeFor(config, row.dag_file), row.dag_file);
  const diff = await officialDiff(crewFile, row.official_path);
  const shown = row.official_path.replace(/^.*site-packages\//, "");
  return [
    "<details>",
    "<summary>Compared with the official Airflow 3 version</summary>",
    "",
    `Official file: \`${shown}\``,
    "",
    diff === ""
      ? "The crew's version is identical to the official file."
      : ["Unified diff, crew fix (`-`) against the official file (`+`):", "", "````diff", diff, "````"].join("\n"),
    "",
    "</details>",
  ].join("\n");
}

export function prBody(row: DagRow, extra: { ci?: CiResult | undefined; compare?: string | undefined } = {}): string {
  const before = parseJson<Finding[]>(row.findings_before, []);
  const gate = parseJson<GateResult | undefined>(row.sonar, undefined);
  const gateLine = !gate
    ? "not run"
    : gate.status === "SKIPPED"
      ? "skipped (SonarQube not configured)"
      : `${gate.status}${gate.url ? ` ([report](${gate.url}))` : ""}`;
  const cost = `${money(row.tirion_cost_usd)}` +
    (row.tirion_covered_usd > 0 ? ` (${money(row.tirion_covered_usd)} covered by the Claude plan)` : "");
  const ci = extra.ci;
  const ciLine = !ci
    ? `- ${CI_WORKFLOW} workflow: waiting for it to finish`
    : ci.status === "success"
      ? `- ${CI_WORKFLOW} workflow: passed in ${length(ci.durationMs)} ([run](${ci.url}))`
      : `- ${CI_WORKFLOW} workflow: ${ci.detail}${ci.url ? ` ([run](${ci.url}))` : ""}`;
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
    ciLine,
    `- Passes: ${row.passes}`,
    `- Tirion cost: ${cost}`,
    "",
    ...(extra.compare ? [extra.compare, ""] : []),
    "**The crew merged nothing.** A human must review this PR and decide whether to merge it.",
    "",
  ].join("\n");
}

/** The PR body for a DAG: the evidence, the CI result when known, and the comparison with the official Airflow 3 file. */
export async function buildPrBody(config: CrewConfig, row: DagRow, ci?: CiResult): Promise<string> {
  return prBody(row, { ci, compare: await officialSection(config, row) });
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
  body?: string,
): Promise<void> {
  const number = prNumberFromUrl(ledger.dag(dagFile)?.pr_url);
  if (!config.github || number === undefined) return;
  try {
    await commentOnPr(config.github, number, `Parked by the DAGshift crew: this DAG needs a human.\n\n${reason}`, fetchFn);
    await updatePr(
      config.github,
      number,
      { title: `${NEEDS_HUMAN_PREFIX}${prTitle(dagFile)}`, ...(body === undefined ? {} : { body }) },
      fetchFn,
    );
    ledger.log(AGENT, dagFile, "pr-parked", `commented on PR #${number} and marked it [needs human]`);
  } catch (err) {
    ledger.log(AGENT, dagFile, "pr-note-failed", err instanceof Error ? err.message : String(err));
  }
}

/**
 * Park an unverified DAG with a one-sentence reason; open or reuse a PR for a verified one and wait for its CI.
 * A verified DAG that touches the metadata database, or whose CI fails or times out, is parked with its PR kept open.
 * Never merges. A GitHub error while opening the PR or waiting for CI is thrown: it is a tool failure.
 */
export async function publish(
  config: CrewConfig,
  ledger: Ledger,
  dagFile: string,
  verified: boolean,
  fetchFn: typeof fetch = fetch,
  options: PublishOptions = {},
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

  const row = ledger.dag(dagFile);
  if (!row) throw new Error(`${dagFile} is not in the ledger`);
  const needsApproval = touchesMetadataDb(row);

  const parkVerified = async (reason: string, body?: string): Promise<PublishResult> => {
    ledger.update(dagFile, { status: "parked", park_reason: reason, branch, finished_at });
    ledger.log(AGENT, dagFile, "parked", reason);
    await markPrNeedsHuman(config, ledger, dagFile, reason, fetchFn, body);
    return { status: "parked", prUrl: ledger.dag(dagFile)?.pr_url ?? undefined, branch, reason };
  };

  if (!config.github) {
    if (needsApproval) return parkVerified(METADATA_DB_REASON);
    ledger.update(dagFile, { status: "ready", branch, finished_at });
    ledger.log(AGENT, dagFile, "ready", `ready on local branch ${branch} (GitHub not configured)`);
    return { status: "ready", prUrl: undefined, branch, reason: undefined };
  }

  const pr = await openOrReusePr(
    config.github,
    {
      branch,
      base: config.baseBranch,
      title: prTitle(dagFile),
      body: await buildPrBody(config, row),
    },
    fetchFn,
  );
  ledger.update(dagFile, { branch, pr_url: pr.url });
  ledger.log(AGENT, dagFile, "pr", `${pr.reused ? "reused" : "opened"} PR ${pr.url}`);

  // The verifier opened this PR before the scan, so its body may be stale: refresh it with the evidence.
  if (needsApproval) return parkVerified(METADATA_DB_REASON, await buildPrBody(config, ledger.dag(dagFile) ?? row));

  if (!pr.headSha) throw new Error(`GitHub gave no head commit for ${pr.url}`);
  const ci = await waitForCi(
    config.github,
    pr.headSha,
    {
      ...options,
      onEvent: (kind, message, data) => ledger.log(AGENT, dagFile, kind, message, data),
    },
    fetchFn,
  );
  ledger.update(dagFile, { ci: JSON.stringify(ci) });
  const body = await buildPrBody(config, ledger.dag(dagFile) ?? row, ci);
  if (ci.status !== "success") return parkVerified(ci.detail, body);

  await updatePr(config.github, pr.number, { title: prTitle(dagFile), body }, fetchFn);
  ledger.update(dagFile, { status: "ready", branch, pr_url: pr.url, finished_at });
  ledger.log(AGENT, dagFile, "ready", `${pr.reused ? "reused" : "opened"} PR ${pr.url}, ${CI_WORKFLOW} passed`);
  return { status: "ready", prUrl: pr.url, branch, reason: undefined };
}

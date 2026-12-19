import { readdirSync } from "node:fs";
import { join, sep } from "node:path";

import { checkDag, riskScore } from "../checks.ts";
import type { CheckResult } from "../checks.ts";
import type { CrewConfig } from "../config.ts";
import type { Ledger } from "../ledger.ts";
import { findOfficial, isAirflowExample, sitePackagesOf } from "../official.ts";

const AGENT = "scout";

/** Every DAG file below `root`, at any depth, as paths relative to it: `.py` files not starting with `_`. */
export function dagFilesUnder(root: string): string[] {
  return (readdirSync(root, { recursive: true }) as string[])
    .map((path) => path.split(sep).join("/"))
    .filter((path) => {
      const parts = path.split("/");
      return path.endsWith(".py") && parts.every((part) => !part.startsWith("_") && !part.startsWith("."));
    })
    .sort((a, b) => a.localeCompare(b));
}

/** Scan every DAG once and fill the queue, riskiest last. Does nothing when the queue was already built. */
export async function scoutAll(config: CrewConfig, ledger: Ledger): Promise<void> {
  const scoutedAt = ledger.getMeta("scouted_at");
  if (scoutedAt) {
    ledger.log(AGENT, null, "kept", `queue kept from scan at ${scoutedAt}`);
    return;
  }

  const names = dagFilesUnder(join(config.repoDir, config.dagsSubdir));
  // Where Airflow 3's own example DAGs live; only asked for when there is an example to compare.
  const sitePackages = names.some(isAirflowExample) ? await sitePackagesOf(config.airflow3Python) : undefined;

  const scanned: { file: string; result: CheckResult; risk: number }[] = [];
  for (const name of names) {
    const file = join(config.dagsSubdir, name);
    const result = await checkDag(config.airflow3Python, file, config.repoDir);
    const risk = riskScore(result.findings);
    ledger.log(AGENT, file, "scanned", `${result.findings.length} finding(s), risk ${risk}`, {
      risk,
      ruffCount: result.ruffCount,
    });
    scanned.push({ file, result, risk });
  }

  scanned.sort((a, b) => a.risk - b.risk || a.file.localeCompare(b.file));

  ledger.transaction(() => {
    scanned.forEach(({ file, result, risk }, index) => {
      const clean = result.findings.length === 0;
      ledger.upsertQueued(file, index + 1, risk, {
        status: clean ? "skipped" : "queued",
        findingsBefore: JSON.stringify(result.findings),
        ruffBefore: result.ruffCount,
        ...(clean ? { parkReason: "already Airflow 3 ready" } : {}),
      });
      if (isAirflowExample(file)) {
        const official = sitePackages === undefined ? undefined : findOfficial(sitePackages, file);
        ledger.update(file, { official_path: official ?? "" });
      }
    });
    ledger.setMeta("scouted_at", new Date().toISOString());
  });
  ledger.log(AGENT, null, "done", `queued ${scanned.length} DAG(s)`);
}

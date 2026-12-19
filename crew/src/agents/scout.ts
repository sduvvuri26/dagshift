import { readdirSync } from "node:fs";
import { join } from "node:path";

import { checkDag, riskScore } from "../checks.ts";
import type { CheckResult } from "../checks.ts";
import type { CrewConfig } from "../config.ts";
import type { Ledger } from "../ledger.ts";

const AGENT = "scout";

/** Scan every DAG once and fill the queue, riskiest last. Does nothing when the queue was already built. */
export async function scoutAll(config: CrewConfig, ledger: Ledger): Promise<void> {
  const scoutedAt = ledger.getMeta("scouted_at");
  if (scoutedAt) {
    ledger.log(AGENT, null, "kept", `queue kept from scan at ${scoutedAt}`);
    return;
  }

  const names = readdirSync(join(config.repoDir, config.dagsSubdir))
    .filter((name) => name.endsWith(".py") && !name.startsWith("_"))
    .sort();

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
    });
    ledger.setMeta("scouted_at", new Date().toISOString());
  });
  ledger.log(AGENT, null, "done", `queued ${scanned.length} DAG(s)`);
}

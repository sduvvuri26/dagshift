import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";

import { exec } from "./exec.ts";

/** Folders of an Airflow 3 install (below site-packages) that ship example DAGs. */
const OFFICIAL_DIRS = [
  ["airflow", "example_dags"],
  ["airflow", "providers", "standard", "example_dags"],
];

const DIFF_LINES = 150;

/** True for the unmodified Airflow 2 examples the crew compares with Airflow 3's own versions. */
export function isAirflowExample(dagFile: string): boolean {
  return dagFile.split("/").includes("airflow_examples");
}

/** `purelib` of the Python that has Airflow 3 installed, or undefined when it cannot be asked. */
export async function sitePackagesOf(python: string): Promise<string | undefined> {
  const result = await exec(python, ["-I", "-c", "import sysconfig; print(sysconfig.get_paths()['purelib'])"], {
    timeoutMs: 30_000,
  });
  const path = result.stdout.trim().split("\n").pop()?.trim() ?? "";
  return result.code === 0 && path !== "" ? path : undefined;
}

/**
 * The official Airflow 3 file for an example DAG: the same file name, then the name with "dataset" replaced by "asset",
 * in `airflow/example_dags` and `airflow/providers/standard/example_dags` of `sitePackages`.
 */
export function findOfficial(sitePackages: string, dagFile: string): string | undefined {
  const name = basename(dagFile);
  const names = [...new Set([name, name.replaceAll("dataset", "asset")])];
  for (const candidate of names) {
    for (const dir of OFFICIAL_DIRS) {
      const path = join(sitePackages, ...dir, candidate);
      if (existsSync(path)) return path;
    }
  }
  return undefined;
}

/** A unified diff of the crew's file against the official one, cut to 150 lines; "" when they are identical. */
export async function officialDiff(crewFile: string, officialFile: string): Promise<string> {
  if (!existsSync(crewFile) || !existsSync(officialFile)) return "";
  if (readFileSync(crewFile, "utf8") === readFileSync(officialFile, "utf8")) return "";
  const result = await exec("diff", ["-u", "--label", "crew fix", "--label", "official Airflow 3", crewFile, officialFile]);
  if (result.code !== 1) return "";
  const lines = result.stdout.replace(/\n$/, "").split("\n");
  if (lines.length <= DIFF_LINES) return lines.join("\n");
  return [...lines.slice(0, DIFF_LINES), `... ${lines.length - DIFF_LINES} more diff lines not shown`].join("\n");
}

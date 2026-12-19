import type { CrewConfig } from "./config.ts";
import { exec, fillCommand } from "./exec.ts";

export interface SonarIssue {
  rule: string;
  severity: string;
  line: number;
  message: string;
  file: string;
}

export interface GateResult {
  /** OK, ERROR, NONE (as SonarQube reports them), SKIPPED (no Sonar configured) or SCAN_FAILED. */
  status: string;
  issues: SonarIssue[];
  url: string;
  /** The failed quality-gate conditions, or why the scan failed. */
  detail: string[];
}

const HTTP_TIMEOUT_MS = 30_000;
const SCANNER_TIMEOUT_MS = 20 * 60_000;
const DEFAULT_SCANNER = "npx --yes @sonar/scan";

interface StatusBody {
  projectStatus?: {
    status?: string;
    conditions?: { status?: string; metricKey?: string; comparator?: string; errorThreshold?: string; actualValue?: string }[];
  };
}

interface IssuesBody {
  issues?: { rule?: string; severity?: string; line?: number; message?: string; component?: string }[];
}

/** Drop trailing "/" characters without a regular expression (no backtracking on long runs of slashes). */
function trimTrailingSlashes(text: string): string {
  let end = text.length;
  while (end > 0 && text[end - 1] === "/") end -= 1;
  return text.slice(0, end);
}

async function getJson<T>(fetchFn: typeof fetch, url: string, token: string): Promise<T> {
  const res = await fetchFn(url, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`${url} answered ${res.status}`);
  return (await res.json()) as T;
}

/**
 * Run the scanner on the worktree as pull request analysis (the SonarQube Cloud free plan refuses branch analysis),
 * wait for the quality gate, then read the gate status and new-code issues of that pull request.
 */
export async function scanAndGate(
  config: CrewConfig,
  worktree: string,
  branch: string,
  prNumber: number,
  baseBranch: string,
  fetchFn: typeof fetch = fetch,
): Promise<GateResult> {
  const sonar = config.sonar;
  if (!sonar) return { status: "SKIPPED", issues: [], url: "", detail: ["Sonar is not configured"] };

  const host = trimTrailingSlashes(sonar.host);
  const url = `${host}/dashboard?${new URLSearchParams({ id: sonar.projectKey, pullRequest: String(prNumber) })}`;
  const [command, ...baseArgs] = fillCommand(process.env.DAGSHIFT_SONAR_SCANNER ?? DEFAULT_SCANNER, {});
  if (!command) return { status: "SCAN_FAILED", issues: [], url, detail: ["scanner command is empty"] };

  const scan = await exec(
    command,
    [
      ...baseArgs,
      `-Dsonar.host.url=${host}`,
      `-Dsonar.organization=${sonar.organization}`,
      `-Dsonar.projectKey=${sonar.projectKey}`,
      `-Dsonar.pullrequest.key=${prNumber}`,
      `-Dsonar.pullrequest.branch=${branch}`,
      `-Dsonar.pullrequest.base=${baseBranch}`,
      "-Dsonar.qualitygate.wait=true",
      "-Dsonar.qualitygate.timeout=900",
    ],
    { cwd: worktree, env: { SONAR_TOKEN: sonar.token }, timeoutMs: SCANNER_TIMEOUT_MS },
  );
  // The scanner exits non-zero when the gate fails, so its exit code says nothing here: the status API decides.
  const scannerTail = (scan.stderr.trim() || scan.stdout.trim()).slice(-800);

  const query = (extra: Record<string, string>) =>
    new URLSearchParams({ pullRequest: String(prNumber), ...extra }).toString();
  let body: StatusBody;
  try {
    body = await getJson<StatusBody>(
      fetchFn,
      `${host}/api/qualitygates/project_status?${query({ projectKey: sonar.projectKey })}`,
      sonar.token,
    );
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return { status: "SCAN_FAILED", issues: [], url, detail: [reason, scannerTail].filter((s) => s !== "") };
  }
  const status = body.projectStatus?.status;
  if (!status) {
    return { status: "SCAN_FAILED", issues: [], url, detail: ["no project status in the response", scannerTail] };
  }

  const detail = (body.projectStatus?.conditions ?? [])
    .filter((c) => c.status === "ERROR")
    .map((c) => `${c.metricKey ?? "?"} ${c.comparator ?? ""} ${c.errorThreshold ?? ""} (actual ${c.actualValue ?? "?"})`.replace(/\s+/g, " "));

  let issues: SonarIssue[] = [];
  try {
    const found = await getJson<IssuesBody>(
      fetchFn,
      `${host}/api/issues/search?${query({ componentKeys: sonar.projectKey, resolved: "false", inNewCodePeriod: "true" })}`,
      sonar.token,
    );
    issues = (found.issues ?? []).map((i) => ({
      rule: i.rule ?? "",
      severity: i.severity ?? "",
      line: i.line ?? 0,
      message: i.message ?? "",
      file: (i.component ?? "").replace(`${sonar.projectKey}:`, ""),
    }));
  } catch (err) {
    detail.push(`could not read issues: ${err instanceof Error ? err.message : String(err)}`);
  }
  return { status, issues, url, detail };
}

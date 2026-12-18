import { join } from "node:path";

export interface GithubConfig {
  token: string;
  repo: string;
}

export interface SonarConfig {
  token: string;
  organization: string;
  projectKey: string;
  host: string;
}

export interface CrewConfig {
  repoDir: string;
  dagsSubdir: string;
  stateDir: string;
  airflow3Python: string;
  tirionCommand: string;
  tirionTimeoutSec: number;
  maxFixPasses: number;
  baseBranch: string;
  branchPrefix: string;
  github: GithubConfig | undefined;
  sonar: SonarConfig | undefined;
  maxRunMinutes: number;
  pauseBetweenDagsSec: number;
}

export const DEFAULT_TIRION_COMMAND =
  "tirion --prompt @{task} --cd {worktree} --access workspace --format result-json " +
  "--prompt-permission-mode fail-on-ask --timeout {timeout}";

type Env = Record<string, string | undefined>;

function text(env: Env, name: string): string | undefined {
  const value = env[name]?.trim();
  return value ? value : undefined;
}

function num(env: Env, name: string, fallback: number): number {
  const raw = text(env, name);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

export function loadConfig(env: Env = process.env): CrewConfig {
  const repoDir = text(env, "DAGSHIFT_REPO_DIR") ?? process.cwd();

  const githubToken = text(env, "GITHUB_TOKEN");
  const githubRepo = text(env, "DAGSHIFT_GITHUB_REPO");
  const sonarToken = text(env, "SONAR_TOKEN");
  const sonarOrg = text(env, "SONAR_ORGANIZATION");
  const sonarKey = text(env, "SONAR_PROJECT_KEY");

  return {
    repoDir,
    dagsSubdir: text(env, "DAGSHIFT_DAGS_SUBDIR") ?? "sample-dags/dags",
    stateDir: text(env, "DAGSHIFT_STATE_DIR") ?? join(repoDir, ".dagshift"),
    airflow3Python: text(env, "DAGSHIFT_AIRFLOW3_PYTHON") ?? join(repoDir, ".venv-af3", "bin", "python"),
    tirionCommand: text(env, "DAGSHIFT_TIRION_COMMAND") ?? DEFAULT_TIRION_COMMAND,
    tirionTimeoutSec: num(env, "DAGSHIFT_TIRION_TIMEOUT_SEC", 900),
    maxFixPasses: num(env, "DAGSHIFT_MAX_FIX_PASSES", 3),
    baseBranch: text(env, "DAGSHIFT_BASE_BRANCH") ?? "main",
    branchPrefix: text(env, "DAGSHIFT_BRANCH_PREFIX") ?? "dagshift/",
    github: githubToken && githubRepo ? { token: githubToken, repo: githubRepo } : undefined,
    sonar:
      sonarToken && sonarOrg && sonarKey
        ? {
            token: sonarToken,
            organization: sonarOrg,
            projectKey: sonarKey,
            host: text(env, "SONAR_HOST_URL") ?? "https://sonarcloud.io",
          }
        : undefined,
    maxRunMinutes: num(env, "DAGSHIFT_MAX_RUN_MINUTES", 0),
    pauseBetweenDagsSec: num(env, "DAGSHIFT_PAUSE_BETWEEN_DAGS_SEC", 0),
  };
}

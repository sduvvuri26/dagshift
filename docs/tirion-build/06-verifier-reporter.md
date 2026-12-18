# Task 06: the Verifier (Airflow 3 + SonarQube gate) and the Reporter (PR or park)

## `crew/src/sonar.ts`
`scanAndGate(config, worktree, branch)`: without `config.sonar` return `{status: "SKIPPED", ...}`. Otherwise run
the scanner (`npx --yes @sonar/scan`, or DAGSHIFT_SONAR_SCANNER) in the worktree with host, organization,
projectKey, `sonar.branch.name=<branch>`, `sonar.qualitygate.wait=true`, `sonar.qualitygate.timeout=900`, and
SONAR_TOKEN in its environment. Then read `/api/qualitygates/project_status?projectKey&branch` and
`/api/issues/search?componentKeys&branch&resolved=false&inNewCodePeriod=true` with a Bearer token and a 30 s
timeout. Return `{status, issues[{rule, severity, line, message, file}], url, detail}` where detail lists the
failed conditions. If the status call fails, return `SCAN_FAILED` with the scanner's tail.

## `crew/src/agents/verifier.ts`
`verify(config, ledger, dagFile)`: run `checkDag` in the worktree; store findings_after, ruff_after and the diff
from base. If checks fail, save feedback (meta `feedback:<file>`) and return `{passed: false}`. If they pass and
GitHub or Sonar is configured, push the branch. Run the gate; store its JSON in `sonar`. A gate that is not OK
or SKIPPED saves the issues as feedback and returns `{passed: false}`. Otherwise clear feedback, return `{passed: true}`.

## `crew/src/github.ts`
REST helpers with a 30 s timeout: `openOrReusePr` (look for an open PR for `owner:branch` first, so a re-run
never opens a second one) and `upsertIssue`.

## `crew/src/agents/reporter.ts`
`publish(config, ledger, dagFile, verified)`: if not verified, park with a one-sentence reason (Tirion's
`NEEDS HUMAN:` sentence if there is one, else the first remaining finding, else "quality gate still failing
after N passes"). If verified, open or reuse a PR whose body lists what was broken and the evidence (Airflow 3
parse, Ruff before/after, gate status with link, passes, Tirion cost) and says the crew merged nothing. Without
GitHub, mark ready with the local branch. Never merge.

## Tests
A fake `fetch` (no network) for openOrReusePr reusing an open PR; publish parking with a NEEDS HUMAN reason.

## Done when
`npm test` and `npx tsc --noEmit` pass.

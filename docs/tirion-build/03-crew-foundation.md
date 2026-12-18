# Task 03: crew foundation (TypeScript, Node 22.18+)

Create the Node project in `crew/`. It runs TypeScript directly with Node's type stripping (no build step for
development), so use only erasable syntax: no enums, no namespaces, no parameter properties, and import local
files with their `.ts` extension.

## Files
- `crew/package.json`: name `dagshift`, `"type": "module"`, `engines.node >=22.18.0`, dependency
  `@future-agi/omega-core` pinned to `1.5.0` (never install anything from the `@omega` scope), dev dependencies
  `typescript` (latest) and `@types/node@22`. Script `test`: `node --test test/*.test.ts`.
- `crew/tsconfig.json`: NodeNext, strict, `types: ["node"]`, `rewriteRelativeImportExtensions`, `erasableSyntaxOnly`,
  `verbatimModuleSyntax`, outDir `dist`, rootDir `src`. `npx tsc --noEmit` must pass from now on.
- `crew/src/config.ts`: `loadConfig()` reads environment variables only and returns a typed `CrewConfig`:
  repoDir (DAGSHIFT_REPO_DIR, default cwd), dagsSubdir (default `sample-dags/dags`), stateDir (default
  `<repoDir>/.dagshift`), airflow3Python, tirionCommand (default
  `tirion --prompt @{task} --cd {worktree} --access workspace --format result-json --prompt-permission-mode fail-on-ask --timeout {timeout}`),
  tirionTimeoutSec (900), maxFixPasses (3), baseBranch (main), branchPrefix (`dagshift/`), github
  (GITHUB_TOKEN + DAGSHIFT_GITHUB_REPO, else undefined), sonar (SONAR_TOKEN + SONAR_ORGANIZATION +
  SONAR_PROJECT_KEY, host default https://sonarcloud.io, else undefined), maxRunMinutes (0 = no limit),
  pauseBetweenDagsSec (0).
- `crew/src/exec.ts`: `exec(cmd, args, {cwd, env, timeoutMs, input})` that never throws and returns
  `{code, signal, stdout, stderr, timedOut, ms}` (SIGKILL on timeout, capture capped at 2 MB);
  `mustExec` that throws with the tail of stderr; `fillCommand(template, values)` that splits on whitespace and
  fills `{name}` placeholders, leaving unknown ones as they are.
- `crew/src/ledger.ts`: class `Ledger` on `node:sqlite` (`DatabaseSync`), WAL, `synchronous=FULL`. Tables:
  `sessions` (session_id, pid, started_at, ended_at, end_reason), `dags` (dag_file PK, rank, risk, status
  queued|running|ready|parked|skipped, passes, branch, pr_url, park_reason, best_guess, findings_before,
  findings_after, ruff_before, ruff_after, sonar, diff, tirion_cost_usd, started_at, finished_at),
  `checkpoints` (dag_file PK, workflow_run_id, superstep, completed, next, checkpoint JSON, updated_at),
  `events` (id, ts, session_id, dag_file, agent, kind, message, data JSON), `meta` (key, value).
  Methods: startSession (marks any session with no end time as `killed` and logs a `resume` event),
  endSession, sessions, log (also prints `ISO [agent] file kind: message`), events, upsertQueued (insert,
  never overwrite), update(partial), addCost, dag, dags (by rank), nextDag (a `running` DAG first, then
  `queued` by rank), saveCheckpoint / checkpoint / clearCheckpoint, getMeta / setMeta, close.

## Tests (`crew/test/foundation.test.ts`, no network, no secrets, temp dirs only)
fillCommand; nextDag order with a running DAG; checkpoint round trip; a session closed without endSession is
marked `killed` when the next session starts.

## Done when
`cd crew && npm install && npm test && npx tsc --noEmit` all pass.

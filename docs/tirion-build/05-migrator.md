# Task 05: the Migrator agent (Ruff, then Tirion as a supervised Omega subagent)

## `crew/src/agents/migrator.ts`
- `taskPrompt(dagFile, findings, feedback, pass)`: the Markdown task Tirion gets. It names the file, says to
  edit only that file and keep behaviour (dag_id, task_ids, schedule meaning, dependencies), lists the
  findings and the feedback from the last check, and gives the rules: prefer `airflow.sdk` imports and
  `airflow.providers.standard.*` operators/sensors; `schedule_interval` → `schedule`; set `catchup`
  explicitly to what the DAG relied on (Airflow 2 defaulted to True); replace removed context variables;
  `xcom_pull` must name `task_ids`; SubDAG → TaskGroup; Dataset → Asset; no metadata-DB sessions (use the REST
  API); no new dependencies, no other files, no commits, no unused imports. If a safe migration needs a human
  decision, leave the file unchanged and answer with one sentence starting `NEEDS HUMAN:`.
- `parseTirionOutput(stdout)`: Tirion's `--format result-json` object has `final_text`, `outcome.status`,
  `session_id`, `permissions.denied`, `usage` and, on failure, `error`. Return
  `{summary, costUsd, sessionId, denied, error}`; non-JSON output becomes the summary.
- `runTirion(config, worktree, taskFile, task)`: build the command with `fillCommand(config.tirionCommand, ...)`,
  wrap it with Omega's `createShellSubagentProfile` and run it with `new CommandSubagentRunner().run(...)` in a
  `new LocalSandbox({ mode: "local", root: worktree, inheritEnv: false, secretEnv })` (secretEnv names come from
  DAGSHIFT_TIRION_ENV). Exit code 75 (provider connection lost) is safe to retry once. Map to
  `ok | timed_out (timeout or exit 143) | asked (permissions.denied > 0) | rate_limited | failed`.
  **Plan limits:** the run uses a subscription (Claude plan through Claude Code), which has usage windows. When
  the error or final text says a usage/rate limit was reached, return `rate_limited` with the reset time if the
  text gives one. Find the exact wording by reading Tirion's docs (`tirion help providers`) and, if you can,
  a real limit message; match it case-insensitively and keep the patterns in one exported constant.
- `migrate(config, ledger, dagFile)`: pass = passes + 1; ensure and clean the worktree (a killed pass may have
  left half-edited files); mark running. On pass 1 apply Ruff's safe fixes and commit them. Re-check; if it
  already passes, record the pass and return without calling Tirion. Otherwise write the task to
  `<stateDir>/tasks/<stem>.pass<N>.md`, run Tirion, add its cost, and if it `failed` without `NEEDS HUMAN`, clean
  the worktree and **throw** (a broken tool must not look like a hard DAG). If it is `rate_limited`, clean the
  worktree, log `rate-limited` with the reset time, sleep until the reset (or 15 minutes when unknown, at most
  5 hours), and run the same pass again: the wait is logged, never counted as a failure. Commit any change, store
  passes and best_guess, log `tirion-start` / `tirion-end`. Return `{pass, changed, tirion, remaining}`.

## `crew/test/fake-tirion.mjs` (tests only, never used for real runs)
A stand-in that accepts `--prompt @file --cd dir`, reads the file name from the task, applies ~20 regex
rewrites (imports to `airflow.sdk` / `airflow.providers.standard`, `schedule_interval=` → `schedule=`, DummyOperator
→ EmptyOperator, `days_ago(1)` → a fixed datetime, simple template context swaps, Dataset → Asset), and prints a
result-json object in Tirion's shape. For metadata-DB tasks it answers `NEEDS HUMAN: ...` and changes nothing.
`FAKE_TIRION_SLEEP_SEC` makes it wait first. It must be clearly weaker than the real agent.

## Tests
parseTirionOutput on a completed object, a failed one, and plain text; taskPrompt contents.

## Done when
`npm test` and `npx tsc --noEmit` pass.

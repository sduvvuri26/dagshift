# Task 04: shared checks, git worktrees, and the Scout agent

## `crew/src/checks.ts`
- `ruffFindings(file, cwd)`: `ruff check --preview --select AIR301,AIR302 --output-format json --no-cache <file>`
  mapped to `{check: "ruff AIR301", line, message}`. Ruff binary: DAGSHIFT_RUFF, else `ruff` next to the
  Airflow 3 Python, else `ruff` on PATH.
- `ruffSafeFix(file, cwd)`: same rules with `--fix` (safe fixes only).
- `airflow3Findings(python, file, cwd)`: run `crew/python/verify_dag.py` (resolve its path from
  `import.meta.url`), parse the `@@RESULT@@` line; if it is missing, return one `checker` finding with the
  tail of stderr instead of throwing.
- `checkDag(python, file, cwd)` → `{passed, findings, ruffCount, airflow}` (both checks in parallel).
- `riskScore(findings)`: weights metadata_db 8, checker 5, context 3, xcom 3, removed_api 3, dataset 2,
  catchup 1, parse 1, anything else 1.
- `formatFindings(findings)`: `- [check] line N: message` per line, `(none)` when empty.

## `crew/src/git.ts`
One worktree and one fixed branch per DAG, so every step can be re-run safely:
`dagStem(file)` (basename without `.py`, unsafe chars → `-`), `branchFor` (`<prefix><stem>`), `worktreeFor`
(`<stateDir>/worktrees/<stem>`), `ensureWorktree` (reuse if present; else `git worktree add`, creating the branch
from the base branch only if it does not exist), `cleanWorktree` (`reset --hard` + `clean -fd`), `commitAll`
(returns false when nothing changed; author "DAGshift crew" with a noreply address), `diffFromBase`
(`git diff base...HEAD`), `pushBranch` (`--force-with-lease`), `headSha`.

## `crew/src/agents/scout.ts`
`scoutAll(config, ledger)`: if meta `scouted_at` is set, log that the queue is kept and return. Otherwise list
`*.py` in the DAG folder (skip names starting with `_`), run `checkDag` on each from the repo root, log one
`scanned` event per DAG, sort by risk then name, and in one transaction insert them with rank, risk,
findings_before (JSON) and ruff_before; a DAG with no findings is `skipped` ("already Airflow 3 ready").

## Tests
riskScore ordering, formatFindings, dagStem. Plus, when `DAGSHIFT_AIRFLOW3_PYTHON` is set (skip otherwise):
scout a temp git repo holding sample DAGs 01, 16 and 25 and check 01 is ranked first and 25 last.

## Done when
`npm test` and `npx tsc --noEmit` pass, with `DAGSHIFT_AIRFLOW3_PYTHON=$PWD/../.venv-af3/bin/python`.

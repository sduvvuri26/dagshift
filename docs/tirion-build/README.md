# Building DAGshift with Tirion

Each file here is one Tirion task. Run them in order from the repository root, in the Tirion terminal app
(so the video can show Tirion building) or headless:

    tirion --prompt @docs/tirion-build/01-repo-and-sample-dags.md

After each task: read the diff, run the "Done when" commands, then commit (one commit per task).
These prompts are kept in the repo as the build log.

| # | Task | Done when |
|---|------|-----------|
| 01 | Repo skeleton and 28 sample Airflow 2.x DAGs | all parse on 2.11, all fail on 3.4.1 |
| 02 | Airflow 3 checker (`crew/python/verify_dag.py`) | findings match the table in the task |
| 03 | Crew foundation: config, exec, SQLite ledger | `npm test` passes the ledger tests |
| 04 | Checks, git worktrees, Scout | `node --test` passes; scout ranks DAGs |
| 05 | Migrator: Ruff + Tirion as an Omega CLI subagent, stand-in Tirion | unit tests pass |
| 06 | Verifier + SonarQube gate, Reporter + GitHub PRs | unit tests pass |
| 07 | Omega workflow per DAG + crew loop + pull-the-plug test | end-to-end test and plug test pass |
| 08 | Morning report page | report renders; screenshot looks right |
| 09 | CLI, npm package, CI, Sonar config, README | `npm pack` works; CI green; gate green |

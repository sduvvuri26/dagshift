# DAGshift

An overnight crew that migrates Apache Airflow 2 DAGs to Airflow 3. It opens one pull request per verified DAG,
parks the ones that need a human, and leaves a morning report. It never merges anything.

## The problem

Airflow 3 removed or moved a lot of what Airflow 2 DAGs rely on: `schedule_interval`, `execution_date` and the
`next_ds` family of template variables, SubDAGs, direct metadata-database access, `contrib` imports, the old
Dataset API and more. A fleet of DAGs breaks in many small, different ways.

The 28 sample DAGs in `sample-dags/dags` were written to show this: **all 28 parse on Airflow 2.11 and all 28 fail on
Airflow 3.4.1**.

## What the four agents do

| Agent | Job |
|-------|-----|
| **Scout** | Checks every DAG once against Airflow 3 (AST checks, a real DagBag parse, Ruff `AIR301`/`AIR302`), scores the risk and builds the queue, easiest first. |
| **Migrator** | Works one DAG at a time in its own git worktree: applies Ruff's safe fixes, then hands what is left to Tirion with the findings as the task. |
| **Verifier** | Re-runs the checks, then the SonarQube quality gate. Feeds anything that remains back to the Migrator, up to a pass limit. |
| **Reporter** | Opens (or reuses) a PR for a verified DAG, or parks the DAG with a one-sentence reason and the agent's best guess. Writes the morning report. |

## Install

```sh
npm install -g dagshift
```

Needs Node 22.18 or newer, git, and a Python with Airflow 3 and Ruff (`make setup-airflow` builds one).

## Quickstart (5 minutes)

```sh
git clone https://github.com/sduvvuri26/dagshift && cd dagshift
make setup                         # Airflow 2.11 and 3.4.1 venvs, Ruff, npm ci
cp .env.example .env               # every variable is optional
cd crew
node src/cli.ts check ../sample-dags/dags/01_weather_ingest.py   # exit 1: it has problems
cd .. && make test                 # unit and end-to-end tests with a stand-in Tirion, no tokens
make night                         # run the crew; output is also kept in .dagshift/night.log
make report                        # rebuild .dagshift/report/index.html and summary.md
make reset                         # dry run: print what a clean re-run would remove
make reset ARGS=--yes              # do it
```

Commands: `dagshift run`, `dagshift check <dag.py>`, `dagshift report`, `dagshift status`, `dagshift reset [--yes]`,
`dagshift --version`. `dagshift --help` lists every environment variable.

### Clean re-runs: `dagshift reset`

`dagshift reset` (or `make reset`, which reads `.env` like `make night`) gets you back to a blank slate:

- It lists the open PRs in `DAGSHIFT_GITHUB_REPO` whose head branch starts with the branch prefix (default `dagshift/`),
  prints each one, closes it with the comment "Closed by dagshift reset before a new run" and deletes its remote branch.
- It deletes the local branches with that prefix, prunes git worktrees and removes the crew state in `.dagshift/`: the
  ledger, worktrees, tasks, report and `night.log` (like `make clean`).
- It ends with `git fetch --prune origin`, so the deleted remote branches are forgotten locally and the next push is
  not rejected with "stale info". (The crew's own push also fetches and retries once on that error.)
- It never touches `main` (or the base branch), other branches, PRs from other prefixes or PRs from forks.
- Without `--yes` it only prints what it would do. If GitHub fails, it stops before touching anything local, so you can
  run it again.

## How the three tools are used

- **Tirion** is the coding agent. The Migrator starts it headless in each DAG's worktree, as a supervised
  subagent with a time limit and a fail-on-ask permission mode. It reads the task file with the remaining findings,
  edits the DAG, and says `NEEDS HUMAN:` when a safe rewrite needs a decision. Its cost is recorded per DAG.
- **SonarQube Cloud** is the quality gate. The Verifier scans each migrated branch, waits for the gate and reads the
  new-code issues; a failing gate sends the DAG back for another pass. The report links to the gate.
- **Omega** (`@future-agi/omega-core`) is the workflow engine. Each DAG runs as a checkpointed workflow, so a
  killed crew resumes the step it was in.

## The plug test

`make plug-test` SIGKILLs the crew in the middle of the third Tirion run, starts it again, and checks that it resumes:

```
PASS second session exited 0 (code=0, signal=null)
PASS first session recorded as killed (killed, done)
PASS DAGs finished before the kill were not worked on again (6 DAGs)
PASS the in-flight DAG logged a resume-dag line (sample-dags/dags/07_email_on_failure.py)
PASS the whole queue finished (8 DAGs, 0 unfinished)
```

## Behaviour worth knowing

- **Restart resumes.** The ledger (SQLite, in `.dagshift/`) and per-DAG checkpoints survive a crash; the next
  session carries on where the last one stopped.
- **The queue is built once.** The first scan fills the queue; later runs keep it. Delete `.dagshift/crew.sqlite`
  (`make clean`) to scan again.
- **A broken tool halts the night.** Three DAGs in a row failing on tool errors means Tirion, git or the checker is
  down, not that the DAGs are hard: those DAGs are requeued and the crew stops with exit 1.
- **Plan usage limits are waited out**, and shown as grey bands on the report timeline.
- **It runs without tokens.** With no GitHub token, branches stay local. With no SonarQube settings, the gate is
  skipped and said so. The tests use a stand-in Tirion that needs neither.
- **Main is never touched.** The crew only writes to its own `dagshift/` branches, and PRs are for humans to merge.

## Limitations

- The checks are static analysis plus a real DAG parse under Airflow 3. Tasks are not executed, so a DAG that
  parses can still misbehave at run time.
- The sample DAGs were written for this project to hit known Airflow 3 breakages; they are not a sample of real
  production DAGs.

## Tested versions

Airflow 2.11.2 and 3.4.1, Ruff 0.16.9, Python 3.12, Node 22, `@future-agi/omega-core` 1.5.0.

## Built during the hackathon

Built with Tirion, one task at a time (the prompts are in `docs/tirion-build/`). Other AI tools used: _list every
AI tool used besides Tirion here before submitting._

## Real overnight run

The log, report and summary from one unattended overnight run (2026-12-19, commit `07782f1`, 7 h 1 min, 80 ready, 18 parked, 32 skipped) are in [`runs/2026-12-19/`](runs/2026-12-19/README.md).

## Links

- Demo video: _placeholder_
- Morning report: _placeholder_

## Licence

MIT. See [LICENSE](LICENSE).

NOTICE: the files in `sample-dags/dags/airflow_examples/` are unmodified copies of the example DAGs from Apache Airflow 2.11.2,
used under the Apache License 2.0. Each keeps its original license header. See `sample-dags/dags/airflow_examples/README.md`.

NOTICE: the files in `sample-dags/dags/airflow_test_dags/` are unmodified copies of the `tests/dags` files from Apache Airflow 2.11.0,
used under the Apache License 2.0. Each keeps its original license header. See `sample-dags/dags/airflow_test_dags/README.md`.

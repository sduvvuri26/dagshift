# DAGshift

An overnight crew that migrates Apache Airflow 2 DAGs to Airflow 3. It opens one pull request per verified DAG,
parks the ones that need a human, and leaves a morning report. It never merges anything.

- Demo video (2:26): https://youtu.be/eGLWJNte_qc
- npm package: https://www.npmjs.com/package/dagshift
- Overnight run folder: [`runs/2026-12-19/`](runs/2026-12-19/README.md)

## The overnight run (19-20 Dec 2026)

One unattended run on a MacBook, lid open, on commit `07782f1`.

| Measure | Result |
|---|---|
| Unattended | 7 h 1 min (2026-12-19 17:27:50Z to 2026-12-20 00:29:22Z) |
| DAGs | 130 |
| Ready | 80 |
| Parked for a human | 18 |
| Already fine | 32 |
| Pull requests opened | 85 |
| SonarQube gates passed | 85 |
| CI runs passed | 80 |
| Provider outages survived | 11 |
| Merges by the crew | 0 |
| Claude plan usage | $8.81, with $0 extra |

![The morning report](docs/images/morning-report.png)

The log, the morning report and a Markdown summary are in [`runs/2026-12-19/`](runs/2026-12-19/README.md).
The README there says how to read the log.

## The problem

Airflow 3 removed or moved a lot of what Airflow 2 DAGs rely on: `schedule_interval`, `execution_date` and the
`next_ds` family of template variables, SubDAGs, direct metadata-database access, `contrib` imports, the old
Dataset API and more. A fleet of DAGs breaks in many small, different ways.

The corpus has 130 DAGs:

- 28 hand-written samples in `sample-dags/dags`. All 28 parse on Airflow 2.11 and all 28 fail on Airflow 3.4.1.
- 47 example DAGs from Apache Airflow 2.11 (`sample-dags/dags/airflow_examples`).
- 55 test DAGs from Apache Airflow 2.11 (`sample-dags/dags/airflow_test_dags`).

## What the four agents do

How one night works. Steps 2 to 5 repeat for every DAG, and Omega saves a checkpoint after each step.

```mermaid
flowchart TD
    A["make night / dagshift run"] --> S["Scout: check all DAGs, build the queue"]
    S --> M["Migrator: Ruff safe fixes, then Tirion fixes the DAG"]
    M --> V["Verifier: Airflow 3 load + Ruff, open PR, SonarQube gate"]
    V -->|checks fail, up to 3 passes| M
    V -->|gate OK| R["Reporter: wait for CI"]
    R -->|CI passed| Ready["Ready PR"]
    R -->|CI failed or needs human| Parked["Parked with a reason"]
    Ready --> Next{"More DAGs?"}
    Parked --> Next
    Next -->|yes| M
    Next -->|no| Report["Morning report"]
```

| Agent | Job |
|-------|-----|
| **Scout** | Checks every DAG once against Airflow 3 (AST checks, a real DagBag parse, Ruff `AIR301`/`AIR302`), scores the risk and builds the queue, easiest first. DAGs that already pass are skipped. |
| **Migrator** | Works one DAG at a time in its own git worktree. It applies Ruff's safe fixes, then gives what is left to Tirion with the findings as the task. |
| **Verifier** | Re-runs the checks. Then it pushes the branch, opens (or reuses) the pull request and runs SonarQube pull request analysis. Anything that remains goes back to the Migrator, up to a pass limit. |
| **Reporter** | Waits for the PR's CI run. A DAG is ready only when that run passes. Otherwise the DAG is parked with a one-sentence reason and the agent's best guess. Writes the morning report. |

Two more rules:

- A DAG that touches the Airflow metadata database is always parked for a human. Its PR stays open, marked
  `[needs human]`, with the reason in a comment.
- For DAGs in `airflow_examples`, the PR holds a diff between the crew's fix and the official Airflow 3 version of the
  same example.

## Install

```sh
npx dagshift --help
npm install -g dagshift
```

Needs Node 22.18 or newer, git, and a Python with Airflow 3 and Ruff (`make setup-airflow` builds one).

## Quickstart (5 minutes)

Run these from the repository root. The crew looks for `.venv-af3` in the current directory.

```sh
git clone https://github.com/sduvvuri26/dagshift && cd dagshift
make setup                         # Airflow 2.11 and 3.4.1 venvs, Ruff, npm ci (needs uv)
cp .env.example .env               # every variable is optional
node crew/src/cli.ts check sample-dags/dags/01_weather_ingest.py   # exit 1: it has problems
make test                          # unit and end-to-end tests with a stand-in Tirion, no tokens
make night                         # run the crew; output is also kept in .dagshift/night.log
make report                        # rebuild .dagshift/report/index.html and summary.md
make reset                         # dry run: print what a clean re-run would remove
make reset ARGS=--yes              # do it
```

`make night` runs the real Tirion, so Tirion must be on your `PATH` and logged in. To use another command, set
`DAGSHIFT_TIRION_COMMAND`. Without `GITHUB_TOKEN` and `DAGSHIFT_GITHUB_REPO` the crew opens no PRs and branches stay
local. Without the SonarQube variables the gate is skipped.

Commands: `dagshift run`, `dagshift check <dag.py>`, `dagshift report`, `dagshift status`, `dagshift reset [--yes]`,
`dagshift --version`. `dagshift --help` lists every environment variable.

## Use it on your own DAGs

1. In your DAG repo, create the Airflow 3 Python that dagshift looks for:

   ```sh
   uv venv --python 3.12 .venv-af3
   uv pip install --python .venv-af3/bin/python "apache-airflow==3.4.1" "ruff==0.16.9" --constraint "https://raw.githubusercontent.com/apache/airflow/constraints-3.4.1/constraints-3.12.txt"
   ```

2. Check one DAG. This uses no AI and no tokens, and it changes nothing:

   ```sh
   npx dagshift check dags/my_dag.py
   ```

3. Install Tirion and sign it in to a model provider. See https://www.tirioncode.com/docs/.

4. Point dagshift at your DAG folder:

   ```sh
   export DAGSHIFT_DAGS_SUBDIR=dags
   ```

   Optionally set `GITHUB_TOKEN` and `DAGSHIFT_GITHUB_REPO` to open PRs. Set `SONAR_TOKEN`, `SONAR_ORGANIZATION` and
   `SONAR_PROJECT_KEY` for the quality gate. See `.env.example`.

5. Run the night from the repo root. If it is stopped, run it again and it resumes:

   ```sh
   npx dagshift run
   ```

6. In the morning, print the status and rebuild the report. Then open `.dagshift/report/index.html` and review the PRs:

   ```sh
   npx dagshift status
   npx dagshift report
   ```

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

## How Tirion, SonarQube Cloud and Omega are used

- **Tirion** is used in two ways. It built this repo: each task in `docs/tirion-build/` is a prompt that Tirion ran.
  It is also the coding agent of the overnight run. The Migrator starts it headless in each DAG's worktree, as a
  subagent supervised by Omega, with a time limit (900 s by default) and a fail-on-ask permission mode. It reads the
  task file with the remaining findings and edits the DAG. It says `NEEDS HUMAN:` when a safe rewrite needs a
  decision. Its cost is recorded per DAG.
- **SonarQube Cloud** gates two things. In CI it scans `main` and every pull request. During the night the Verifier
  opens the PR first, then runs the scan as pull request analysis, because the free plan only analyses pull
  requests. It waits for the gate and reads the new-code issues. A failing gate sends the DAG back for another pass.
  The report links to each gate.
- **Omega** (`@future-agi/omega-core`) is the workflow engine and the subagent supervisor. Each DAG runs as a
  checkpointed workflow (migrate, verify, publish). If the crew is killed, the next session resumes the step it was in.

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

- **Restart resumes.** The ledger (SQLite, in `.dagshift/`) and per-DAG checkpoints survive a crash. The next
  session carries on where the last one stopped.
- **The queue is built once.** The first scan fills the queue and later runs keep it. Delete `.dagshift/crew.sqlite`
  (`make clean`) to scan again.
- **Provider outages are retried.** When the model provider is down, Tirion is run again after 1, 2, 5, then 10
  minutes. A DAG waits at most one hour in total. These waits do not count as failed passes. The overnight run
  survived 11 of them.
- **Tool failures cause a cooldown.** If three DAGs in a row fail on tool errors, the crew waits 10 minutes and tries
  them again. It halts with exit 1 only after 6 cooldowns in a row with no DAG finishing in between.
- **Plan usage limits are waited out**, until the reset time (15 minutes if none is given, 5 hours at most). Both kinds
  of wait show as grey bands on the report timeline.
- **CI is waited for.** The Reporter polls the PR's CI run every 30 seconds for up to 40 minutes. A failed or
  timed-out run parks the DAG with the failed job and step as the reason.
- **It runs without tokens.** With no GitHub token, branches stay local. With no SonarQube settings, the gate is
  skipped and the report says so. The tests use a stand-in Tirion that needs neither.
- **Main is never touched.** The crew only writes to its own `dagshift/` branches, and PRs are for humans to merge.
- **`dagshift reset` starts over.** See above.

## Limitations

- The checks are static analysis plus a real DAG parse under Airflow 3. Tasks are not executed, so a DAG that
  parses can still misbehave at run time.
- "Ready" means the checks, the SonarQube gate and CI all pass. A human must still review every PR before merging.
- Some of the vendored test DAGs are deliberately broken. They test Airflow itself, so the crew parks them rather
  than change what they are for.
- The SonarQube free plan analyses pull requests only, so each DAG needs a PR before it can be scanned. That needs
  GitHub access.
- The vendored Apache files are kept byte-for-byte. `sonar-project.properties` ignores three Sonar rules there:
  `python:S5443` (hard-coded `/tmp` paths), `python:S5332` (plain HTTP URLs) and `python:S3699`. In
  `airflow_test_dags`, only `python:S5443` is ignored. Every other rule still applies.
- The 28 sample DAGs were written for this project to hit known Airflow 3 breakages. They are not a sample of real
  production DAGs.

## Built during the hackathon

Everything in this repo was built between Dec 17 and Dec 23 2026.

- **Main build tool: Tirion.** It built the repo one task at a time. The prompts are in `docs/tirion-build/`, and the
  commit messages say "built with Tirion".
- **Claude** was used for planning, for writing the Tirion task prompts, for reviewing each diff and for diagnosing
  problems in the runs.
- **Claude Code** is the model provider Tirion uses, through a Claude plan.

## Tested versions

Airflow 2.11.2 and 3.4.1, Ruff 0.16.9, Python 3.12, Node 22, `@future-agi/omega-core` 1.5.0.

## Licence

MIT. See [LICENSE](LICENSE).

NOTICE: the files in `sample-dags/dags/airflow_examples/` are unmodified copies of the example DAGs from Apache Airflow 2.11.2,
used under the Apache License 2.0. Each keeps its original license header. See `sample-dags/dags/airflow_examples/README.md`.

NOTICE: the files in `sample-dags/dags/airflow_test_dags/` are unmodified copies of the `tests/dags` files from Apache Airflow 2.11.0,
used under the Apache License 2.0. Each keeps its original license header. See `sample-dags/dags/airflow_test_dags/README.md`.

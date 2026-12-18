# Task 09: CLI, npm package, CI, SonarQube config, README

## CLI and package
- `crew/src/cli.ts` (shebang `#!/usr/bin/env -S node --no-warnings=ExperimentalWarning`): `dagshift run`,
  `dagshift check <dag.py>` (exit 1 when the DAG has problems), `dagshift report`, `dagshift status`,
  `dagshift --version`, help text listing the environment variables.
- `crew/package.json`: `bin.dagshift = dist/cli.js`; `files`: dist, python/verify_dag.py, README.md, LICENSE;
  scripts `build` (tsc + chmod), `prepack` (build, copy ../README.md and ../LICENSE), `postpack` (remove the
  copies), `typecheck`; keywords, MIT, repository (directory `crew`), homepage.
- `npm pack`, install the tarball in a temp folder and run `dagshift check` on a sample DAG from it.

## Repo files
- `.env.example` with every variable, no real values, and a comment for each.
- Makefile targets: `setup` (setup-airflow + `npm ci`), `test`, `plug-test`, `night` (sources `.env`, tees
  `.dagshift/night.log`), `report`, `clean`.
- `sonar-project.properties`: sources crew/src, crew/python, crew/scripts, sample-dags/dags; tests crew/test;
  Python 3.12; lcov from `crew/coverage/lcov.info`; coverage exclusions for sample-dags, scripts and python.
  Organization and project key come from CI variables, not the file.
- `.github/workflows/ci.yml`: on push to main and on PRs: checkout with full history, Node 22, uv, install
  Airflow 3.4.1 + Ruff, `npm ci`, `npm test` with lcov coverage, the plug test, then the SonarQube scan action
  when `SONAR_TOKEN` is set (secret) with `SONAR_ORGANIZATION` / `SONAR_PROJECT_KEY` (variables). Use the latest
  major versions of the actions.

## README.md
Problem first (Airflow 3 breakages; all 28 sample DAGs parse on 2.11 and fail on 3.4.1), what the four agents
do, a one-line install from npm, a 5-minute quickstart, how Tirion, SonarQube Cloud and Omega are each used,
the plug test output, behaviour worth knowing (restart resumes, queue built once, broken tool halts the night,
running without tokens), limitations (static checks plus a real parse, not task execution; the sample DAGs were
written for this project), tested versions, a "Built during the hackathon" section that lists every AI tool
used besides Tirion, and the MIT licence. Leave placeholders for the demo video and the report link.

## Done when
`npm pack` works, CI is green on main, and the SonarQube Cloud quality gate on main passes.

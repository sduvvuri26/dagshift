# Task 08: the morning report

The report is what a person reads first in the morning, and it competes for a "best morning report" prize, so
it should be clear at a glance and every claim should link to its evidence.

## `crew/src/report.ts`
Build everything from the ledger only. `summarize(ledger)` → total, ready, parked, skipped, pending, costUsd,
hours (first session start to last event), crashes (sessions ended as `killed`).

`renderHtml(ledger)`: one self-contained static HTML page (inline CSS, no scripts, no external fonts or images),
light and dark via `prefers-color-scheme`, readable on a phone:
1. Top line: "**N of M DAGs ready to merge**, K need you, S skipped." and one pill link per PR.
2. Stat tiles: hours unattended, crashes survived, Tirion cost, "0 merges by the crew".
3. **Needs you**: each parked DAG as an expandable card with the one-sentence reason and the agent's best guess.
4. **Ready to merge**: each DAG card with what broke under Airflow 3, Ruff AIR findings before → after, the
   SonarQube gate status linking to SonarQube, passes, cost, and a coloured diff (first 160 lines).
5. **Night timeline**: one bar per DAG from start to finish (green ready, amber parked) and a red mark for each
   crash and resume, plus a grey band for each wait on a plan usage limit (from `rate-limited` events).
Escape every value from the ledger (file names and Tirion text are untrusted).

`renderMarkdown(ledger)`: the same top line and two lists, for a GitHub issue. `writeReport(config, ledger)`
writes `<stateDir>/report/index.html` and `summary.md`; it also runs as a script.

## Tests
Counts, HTML escaping of a park reason containing `<REST>`, and the Markdown summary.

## Done when
Tests pass. Generate the report from the end-to-end test's ledger, open it in a browser and take a screenshot.
Fix anything that looks cramped or unclear before committing.

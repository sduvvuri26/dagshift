# Real overnight run, 2026-12-19

Evidence of one official unattended DAGshift night run.

| | |
|---|---|
| Started | `2026-12-19T17:27:50.246Z` (first timestamped line of `night.log`) |
| Ended | `2026-12-20T00:29:22.074Z` (last line of `night.log`) |
| Duration | 7 h 1 min 31.8 s |
| Final counts | `done: 80 ready, 18 parked, 32 skipped, 0 still queued` |
| Provider-retry events | 11 (`provider-retry:` lines; each is paired with a `tirion-end: provider_retry`) |
| Commit | `07782f1` |
| Machine | a MacBook, unattended, lid open |

The first two lines of `night.log` are a Node `ExperimentalWarning` about SQLite, with no timestamp. The start time above is the first line that has one.

## Files

- `night.log`: the raw run log.
- `index.html`: the morning report. Open it in a browser.
- `summary.md`: the same report as Markdown.

`crew.sqlite` from the run is not published.

The only edit to these copies is that the home directory path was replaced with `~` (two lines in each file, all in ruff check commands quoted in error messages). Nothing else was changed.

## How to read the log

Every line has the form:

```
<UTC timestamp> [<agent>] <file> <event>: <detail>
```

- Agents: `scout` (scans and scores risk), `migrator` (runs Tirion on the file), `verifier` (re-checks the result), `reporter` (opens or reuses the PR and waits for CI), `crew` (the orchestrator).
- Lines about the whole run use `-` in place of a file, for example `[crew] - night-done: ...`.
- Typical events for one DAG, in order: `scanned`, `tirion-start`, `tirion-end` (`ok`, `asked`, `failed` or `provider_retry`), `verify`, `pr`, `ci-wait`, `ci-done`, then `ready` or `parked`, and finally `dag-finished`.
- `provider-retry` means the model provider had an outage. The crew waited and tried the file again.
- `dag-finished: ready <PR url>` means the DAG ended with a PR whose CI passed. `dag-finished: parked` means it needs a human, and the reason is on the preceding `parked`, `pr-parked` or `dag-failed` line.
- The last line, `night-done`, holds the final counts.

Useful searches:

```sh
grep ' provider-retry: ' night.log      # provider outages
grep ' dag-finished: parked' night.log  # DAGs that need a human
grep ' dag-failed: ' night.log          # crew errors
```

# Task 07: the Omega workflow per DAG, the crew loop, and the pull-the-plug test

Read Omega's workflow docs before coding (the package is `@future-agi/omega-core@1.5.0`):
https://github.com/future-agi/omega/blob/main/docs/public-docs/orchestration/workflows.md and recipe 39
(crash-safe workflow) in its cookbook. Confirm the names below against the installed package's exports.

## `crew/src/workflow.ts`
- Register three Omega `tool(...)`s that wrap the agents: `migrate_dag`, `verify_dag`, `publish_dag`
  (`annotations.timeoutMs` 2 h for the first two, 10 min for publish).
- `dagWorkflow(config)` with `defineWorkflow`: `inputStep()` → `toolStep("migrate")` → `toolStep("verify")`, a
  `workflowLoopEdge("verify", "migrate", { until: { path: "output.content.passed", equals: true }, maxPasses })`
  where maxPasses gives at most `config.maxFixPasses` migrate passes in total (check the semantics with a test),
  then a `fallback` edge verify → `toolStep("publish", { verified: "{{nodes.verify.content.passed}}" })` →
  `outputStep("final")`.
- `createRunner`: `AgentWorkflowRunner` on an `OmegaRuntime` with those tools and an empty `ProviderRegistry`;
  its `onEvent` saves every `workflow.checkpointed` event's checkpoint to the ledger **before the next superstep
  starts** (the runner awaits onEvent).
- `runDag(config, ledger, dagFile)`: if the ledger has a checkpoint for the DAG, log
  `resuming at superstep N: skipping [...], next [...]` and `runner.resume(workflow, { input }, { checkpoint })`;
  else `runner.run`. `runError(run)` finds a failed run's reason in `run.error`, `output.error` or the last failed step.

## `crew/src/crew.ts` (`main()`, also runnable directly)
Open the ledger at `<stateDir>/crew.sqlite`, start a session, record `night_started_at` once. SIGINT/SIGTERM:
finish the step in hand, then stop. Scout, then loop: stop when time is up (`maxRunMinutes`), take `nextDag()`,
`runDag`, and on a failed run park the DAG with `crew error: ...`. **Three tool failures in a row** mean a tool
is down: requeue those DAGs, log `halted`, stop. Clear the checkpoint after each DAG, log `dag-finished`, rebuild
the report, sleep `pauseBetweenDagsSec`. At the end log `night-done` with counts and end the session.

## `crew/scripts/plug-test.ts`
Copy sample DAGs 01 to 08 into a throwaway git repo, start the crew with the stand-in Tirion
(`FAKE_TIRION_SLEEP_SEC=4`, no tokens), SIGKILL it on the third `tirion-start` line, start it again, and print
PASS/FAIL for: second session exited 0; first session recorded as killed; DAGs finished before the kill were not
worked on again; the in-flight DAG logged a `resume-dag` line; the whole queue finished. Exit 1 on any FAIL.

## `crew/test/crew.test.ts`
End-to-end (skip without DAGSHIFT_AIRFLOW3_PYTHON): DAGs 01, 12, 25 in a temp repo with the stand-in Tirion →
01 and 12 ready, 25 parked mentioning the metadata database, 12's diff contains `macros.ds_add`, and `main`
still has the original 01.

## Done when
`npm test`, `npx tsc --noEmit` and `node scripts/plug-test.ts` pass. Paste the plug test's PASS lines into the
commit message.

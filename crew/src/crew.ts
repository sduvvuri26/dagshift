import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { scoutAll } from "./agents/scout.ts";
import { loadConfig } from "./config.ts";
import type { CrewConfig } from "./config.ts";
import { Ledger } from "./ledger.ts";
import { writeReport } from "./report.ts";
import { createRunner, runDag, runError } from "./workflow.ts";
import type { DagToolHooks } from "./workflow.ts";

const AGENT = "crew";
/** Tool failures in a row that mean a tool (Tirion, git, the checker) is down, not that the DAGs are hard. */
const HALT_AFTER_FAILURES = 3;
/** After that many tool failures in a row the crew cools down instead of stopping, and works on afterwards. */
const COOLDOWN_MS = 10 * 60_000;
/** Cooldowns in a row, with no DAG finishing in between, after which the night really ends as halted. */
const HALT_AFTER_COOLDOWNS = 6;

export interface CrewOptions {
  /** Environment for `loadConfig`; defaults to `process.env`. */
  env?: Record<string, string | undefined>;
  /** Hooks handed to the agents' tools (tests). */
  hooks?: DagToolHooks;
  /** Print each ledger event to stdout (default true). */
  echo?: boolean;
  /** Stop cleanly on SIGINT and SIGTERM (default true). */
  installSignalHandlers?: boolean;
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Sleep that ends early when `signal` aborts. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (ms <= 0 || signal.aborted) {
      resolve();
      return;
    }
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done);
  });
}

/** Rebuild the morning report. A report problem never stops the night. */
function rebuildReport(config: CrewConfig, ledger: Ledger): void {
  try {
    writeReport(config, ledger);
  } catch (err) {
    ledger.log(AGENT, null, "report-failed", message(err));
  }
}

function timeIsUp(config: CrewConfig, ledger: Ledger): boolean {
  if (config.maxRunMinutes <= 0) return false;
  const started = Date.parse(ledger.getMeta("night_started_at") ?? "");
  return Number.isFinite(started) && Date.now() - started > config.maxRunMinutes * 60_000;
}

/** Run the night: scout, then one DAG at a time through the workflow. Returns the process exit code. */
export async function main(options: CrewOptions = {}): Promise<number> {
  const config = loadConfig(options.env ?? process.env);
  const ledger = new Ledger(join(config.stateDir, "crew.sqlite"), { echo: options.echo ?? true });
  ledger.startSession();
  if (!ledger.getMeta("night_started_at")) ledger.setMeta("night_started_at", new Date().toISOString());

  // First signal: finish the step in hand, then stop. Second signal: stop now.
  const stop = new AbortController();
  const onSignal = (name: string) => {
    if (stop.signal.aborted) process.exit(130);
    ledger.log(AGENT, null, "stopping", `${name} received: finishing the step in hand, then stopping`);
    stop.abort();
  };
  const onInt = () => onSignal("SIGINT");
  const onTerm = () => onSignal("SIGTERM");
  if (options.installSignalHandlers ?? true) {
    process.on("SIGINT", onInt);
    process.on("SIGTERM", onTerm);
  }

  let reason = "done";
  let exitCode = 0;
  try {
    await scoutAll(config, ledger);
    const built = createRunner(config, ledger, options.hooks);
    const failed: string[] = [];
    let cooldowns = 0;

    for (;;) {
      if (stop.signal.aborted) {
        reason = "signal";
        break;
      }
      if (timeIsUp(config, ledger)) {
        reason = "time-up";
        ledger.log(AGENT, null, "time-up", `maxRunMinutes (${config.maxRunMinutes}) reached`);
        break;
      }
      const next = ledger.nextDag();
      if (!next) break;
      const dagFile = next.dag_file;

      let error: string | undefined;
      let drained = false;
      try {
        const run = await runDag(config, ledger, dagFile, built, { drain: stop.signal });
        if (run.status === "waiting" && stop.signal.aborted) drained = true;
        else if (run.status !== "succeeded") error = runError(run);
      } catch (err) {
        error = message(err);
      }

      if (drained) {
        // The checkpoint is saved; the next session resumes this DAG.
        reason = "signal";
        break;
      }

      ledger.clearCheckpoint(dagFile);
      if (error !== undefined) {
        const parkReason = `crew error: ${error}`.replace(/\s+/g, " ").slice(0, 500);
        ledger.update(dagFile, { status: "parked", park_reason: parkReason, finished_at: new Date().toISOString() });
        ledger.log(AGENT, dagFile, "dag-failed", parkReason);
        failed.push(dagFile);
        if (failed.length >= HALT_AFTER_FAILURES) {
          const requeued = [...failed];
          for (const file of requeued) ledger.update(file, { status: "queued", park_reason: null, finished_at: null });
          failed.length = 0;
          if (cooldowns >= HALT_AFTER_COOLDOWNS) {
            ledger.log(
              AGENT,
              null,
              "halted",
              `${HALT_AFTER_FAILURES} tool failures in a row after ${cooldowns} cooldowns: a tool is down; requeued ${requeued.join(", ")}`,
              { requeued, cooldowns },
            );
            reason = "halted";
            exitCode = 1;
            break;
          }
          cooldowns += 1;
          ledger.log(
            AGENT,
            null,
            "cooldown",
            `${requeued.length} tool failures in a row: waiting ${COOLDOWN_MS / 60_000} min, then trying again (cooldown ${cooldowns} of ${HALT_AFTER_COOLDOWNS})`,
            { requeued, cooldown: cooldowns, waitMs: COOLDOWN_MS },
          );
          rebuildReport(config, ledger);
          await (options.hooks?.sleep ? options.hooks.sleep(COOLDOWN_MS) : pause(COOLDOWN_MS, stop.signal));
          continue;
        }
      } else {
        failed.length = 0;
        cooldowns = 0;
      }

      const row = ledger.dag(dagFile);
      ledger.log(AGENT, dagFile, "dag-finished", `${row?.status ?? "unknown"}${row?.pr_url ? ` ${row.pr_url}` : ""}`);
      rebuildReport(config, ledger);
      await pause(config.pauseBetweenDagsSec * 1000, stop.signal);
    }
  } catch (err) {
    reason = "crashed";
    exitCode = 1;
    ledger.log(AGENT, null, "crashed", message(err));
  } finally {
    if (options.installSignalHandlers ?? true) {
      process.off("SIGINT", onInt);
      process.off("SIGTERM", onTerm);
    }
  }

  const rows = ledger.dags();
  const count = (status: string) => rows.filter((r) => r.status === status).length;
  const counts = {
    total: rows.length,
    ready: count("ready"),
    parked: count("parked"),
    skipped: count("skipped"),
    queued: count("queued") + count("running"),
  };
  ledger.log(
    AGENT,
    null,
    "night-done",
    `${reason}: ${counts.ready} ready, ${counts.parked} parked, ${counts.skipped} skipped, ${counts.queued} still queued`,
    { reason, ...counts },
  );
  rebuildReport(config, ledger);
  ledger.endSession(reason);
  ledger.close();
  return exitCode;
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
  process.exitCode = await main();
}

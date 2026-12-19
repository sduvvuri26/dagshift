import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
  workflowEdge,
  workflowLoopEdge,
} from "@future-agi/omega-core";
import type {
  AgentWorkflowCheckpoint,
  AgentWorkflowRunOutput,
  AgentWorkflowStreamEvent,
  JsonValue,
  OmegaWorkflow,
  ToolDefinition,
} from "@future-agi/omega-core";

import { migrate } from "./agents/migrator.ts";
import { publish } from "./agents/reporter.ts";
import type { PublishOptions } from "./agents/reporter.ts";
import { verify } from "./agents/verifier.ts";
import type { CrewConfig } from "./config.ts";
import type { Ledger } from "./ledger.ts";

const TWO_HOURS_MS = 2 * 60 * 60 * 1000;
const ONE_HOUR_MS = 60 * 60 * 1000;

export interface DagToolHooks {
  /** Passed on to `migrate`, so tests need not wait for a usage limit. */
  sleep?: (ms: number) => Promise<void>;
  /** Passed on to `verify` and `publish` (fake GitHub or Sonar in tests). */
  fetchFn?: typeof fetch;
  /** Passed on to `publish`: clock, sleep and limits of the CI wait (tests). */
  ci?: PublishOptions;
}

/** The three tools that wrap the agents. Each takes `{ dagFile }`; a throw in an agent fails the tool and the run. */
export function createDagTools(config: CrewConfig, ledger: Ledger, hooks: DagToolHooks = {}): ToolDefinition[] {
  const migrateTool = tool({
    name: "migrate_dag",
    description: "Run one migration pass (Ruff safe fixes, then Tirion) on one DAG file.",
    inputSchema: { dagFile: "string" },
    annotations: { timeoutMs: TWO_HOURS_MS, idempotent: true },
    execute: async ({ dagFile }: { dagFile: string }): Promise<JsonValue> => {
      const result = await migrate(config, ledger, dagFile, hooks.sleep ? { sleep: hooks.sleep } : {});
      return {
        pass: result.pass,
        changed: result.changed,
        tirion: result.tirion?.status ?? "not-needed",
        remaining: result.remaining.length,
      };
    },
  });

  const verifyTool = tool({
    name: "verify_dag",
    description: "Check one migrated DAG with the Airflow 3 checker, Ruff and the SonarQube gate.",
    inputSchema: { dagFile: "string" },
    annotations: { timeoutMs: TWO_HOURS_MS, idempotent: true },
    execute: async ({ dagFile }: { dagFile: string }): Promise<JsonValue> => {
      const result = await verify(config, ledger, dagFile, hooks.fetchFn);
      return { passed: result.passed, findings: result.findings.length, gate: result.gate?.status ?? "none" };
    },
  });

  const publishTool = tool({
    name: "publish_dag",
    description: "Open or reuse the pull request for a verified DAG and wait for its CI, or park the DAG. Never merges.",
    inputSchema: { dagFile: "string", verified: "boolean" },
    // Publishing waits for the PR's CI run: up to 40 minutes, plus the GitHub calls around it.
    annotations: { timeoutMs: ONE_HOUR_MS },
    execute: async ({ dagFile, verified }: { dagFile: string; verified: boolean }): Promise<JsonValue> => {
      const result = await publish(config, ledger, dagFile, verified, hooks.fetchFn, hooks.ci);
      return { status: result.status, prUrl: result.prUrl ?? null, reason: result.reason ?? null };
    },
  });

  return [migrateTool, verifyTool, publishTool];
}

/**
 * input -> migrate -> verify, looping back to migrate until verify passes (at most `maxFixPasses` migrate passes in
 * total: Omega counts the first pass in `maxPasses`), then verify -> publish -> final.
 */
export function dagWorkflow(config: CrewConfig): OmegaWorkflow {
  return defineWorkflow({
    id: "dagshift-dag",
    name: "dagshift-dag",
    description: "Migrate one Airflow 2 DAG to Airflow 3 and publish it, or park it.",
    steps: [
      inputStep("input"),
      toolStep("migrate", "migrate_dag", { arguments: { dagFile: "{{input.dagFile}}" } }),
      toolStep("verify", "verify_dag", { arguments: { dagFile: "{{input.dagFile}}" } }),
      toolStep("publish", "publish_dag", {
        arguments: { dagFile: "{{input.dagFile}}", verified: "{{nodes.verify.content.passed}}" },
      }),
      outputStep("final"),
    ],
    edges: [
      workflowEdge("input", "migrate"),
      workflowEdge("migrate", "verify"),
      workflowLoopEdge("verify", "migrate", {
        until: { path: "output.content.passed", equals: true },
        maxPasses: Math.max(1, Math.floor(config.maxFixPasses)),
      }),
      workflowEdge("verify", "publish", { kind: "fallback" }),
      workflowEdge("publish", "final"),
    ],
    entryNodeIds: ["input"],
    outputNodeId: "final",
  });
}

export interface DagRunner {
  runner: AgentWorkflowRunner;
  workflow: OmegaWorkflow;
  /** The DAG the run in progress belongs to; checkpoints are saved under it. */
  current: { dagFile: string | undefined };
}

/** An `AgentWorkflowRunner` on a runtime with the three tools and no model providers. Checkpoints go to the ledger. */
export function createRunner(config: CrewConfig, ledger: Ledger, hooks: DagToolHooks = {}): DagRunner {
  const tools = createDagTools(config, ledger, hooks);
  const registry = new ToolRegistry({ validateInput: true });
  for (const t of tools) registry.register(t);
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry(), tools: registry });
  const workflow = dagWorkflow(config);
  const current: DagRunner["current"] = { dagFile: undefined };

  const runner = new AgentWorkflowRunner({
    runtime,
    journal: false,
    // Awaited by the runner, so the checkpoint is on disk before the next superstep starts.
    onEvent: (event: AgentWorkflowStreamEvent) => {
      if (event.kind !== "workflow.checkpointed" || !event.checkpoint) return;
      const dagFile = current.dagFile;
      if (!dagFile) return;
      ledger.saveCheckpoint({
        dagFile,
        workflowRunId: event.workflowRunId,
        superstep: event.checkpoint.superstep,
        completed: [...event.checkpoint.completedNodeIds],
        next: [...event.checkpoint.nextNodeIds],
        checkpoint: event.checkpoint,
      });
    },
  });
  return { runner, workflow, current };
}

/** Why a run failed: `run.error`, `output.error`, or the last failed step's error. */
export function runError(run: AgentWorkflowRunOutput): string {
  const top = (run as { error?: unknown }).error;
  if (typeof top === "string" && top !== "") return top;
  const out = run.output;
  if (out !== null && typeof out === "object" && !Array.isArray(out)) {
    const e = (out as { error?: unknown }).error;
    if (typeof e === "string" && e !== "") return e;
  }
  for (const step of [...run.steps].reverse()) {
    if (step.status === "failed") {
      const text = step.error ?? step.toolResult?.error;
      if (text) return text;
    }
  }
  return `workflow ${run.status}${run.statusReason ? ` (${run.statusReason})` : ""}`;
}

/** Run (or resume) the workflow for one DAG. */
export async function runDag(
  config: CrewConfig,
  ledger: Ledger,
  dagFile: string,
  built: DagRunner = createRunner(config, ledger),
  options: { signal?: AbortSignal; drain?: AbortSignal } = {},
): Promise<AgentWorkflowRunOutput> {
  built.current.dagFile = dagFile;
  const input = {
    input: { dagFile },
    ...(options.signal ? { signal: options.signal } : {}),
    // A drain finishes the step in hand, then returns `waiting` at a checkpoint that `resume` continues.
    ...(options.drain ? { drain: options.drain } : {}),
  };
  let saved = ledger.checkpoint(dagFile);
  if (saved && saved.next.length === 0) {
    // A checkpoint with nothing left to run belongs to a finished run: start over rather than resume it.
    ledger.clearCheckpoint(dagFile);
    saved = undefined;
  }
  if (saved) {
    ledger.log(
      "crew",
      dagFile,
      "resume-dag",
      `resuming at superstep ${saved.superstep}: skipping [${saved.completed.join(", ")}], next [${saved.next.join(", ")}]`,
    );
    return built.runner.resume(built.workflow.workflow, input, { checkpoint: saved.checkpoint as AgentWorkflowCheckpoint });
  }
  return built.runner.run(built.workflow.workflow, input);
}

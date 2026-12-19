// Test-only stand-in for `tirion --prompt @file --cd dir --format result-json`.
// It is deliberately much weaker than the real agent: a handful of regex rewrites, nothing smarter.
// It never fixes xcom_pull, catchup, SubDAGs or anything that touches the metadata DB. Never use it for real runs.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const argv = process.argv.slice(2);
const valueOf = (flag) => {
  const i = argv.indexOf(flag);
  return i >= 0 ? argv[i + 1] : undefined;
};

const sleepSec = Number(process.env.FAKE_TIRION_SLEEP_SEC ?? 0);
if (sleepSec > 0) await new Promise((done) => setTimeout(done, sleepSec * 1000));

function emit(status, text, extra = {}) {
  const failed = status === "failed";
  const result = {
    schema_version: 1,
    outcome: { status },
    exit_code: failed ? 1 : 0,
    exit_classification: failed ? "failure" : "success",
    tools: { calls: 1, successes: 1, errors: 0, denials: 0 },
    permissions: { mode: "fail-on-ask", auto_approved: 0, denied: 0 },
    usage: { turn: { estimated_usd_micros: 0 }, session: { estimated_usd_micros: 0 } },
    model_steps: 1,
    ...extra,
  };
  if (failed) result.error = text;
  else {
    result.final_text = text;
    result.session_id = "fake-session";
  }
  process.stdout.write(`${JSON.stringify(result)}\n`);
  process.exit(failed ? 1 : 0);
}

// FAKE_TIRION_LIMIT_ONCE=<marker file>: hit a usage limit on the first call, behave normally afterwards.
const marker = process.env.FAKE_TIRION_LIMIT_ONCE;
if (marker && !existsSync(marker)) {
  writeFileSync(marker, "hit");
  emit("failed", "Claude usage limit reached. Your limit resets at 3pm.");
}

// FAKE_TIRION_COUNTER=<file> counts the calls. The first FAKE_TIRION_STREAM_FAIL_TIMES calls fail like a provider
// outage, the next FAKE_TIRION_PLAIN_FAIL_TIMES calls fail with an ordinary error, and later calls behave normally.
const counterFile = process.env.FAKE_TIRION_COUNTER;
const streamFails = Number(process.env.FAKE_TIRION_STREAM_FAIL_TIMES ?? 0);
const plainFails = Number(process.env.FAKE_TIRION_PLAIN_FAIL_TIMES ?? 0);
if (counterFile && streamFails + plainFails > 0) {
  const calls = existsSync(counterFile) ? Number(readFileSync(counterFile, "utf8")) : 0;
  writeFileSync(counterFile, String(calls + 1));
  if (calls < streamFails) {
    emit("failed", "provider stream failed: Claude Code stopped before it answered · try again");
  }
  if (calls < streamFails + plainFails) emit("failed", "fake plain failure: something broke");
}

const promptArg = valueOf("--prompt") ?? "";
const taskFile = promptArg.startsWith("@") ? promptArg.slice(1) : undefined;
const cwd = resolve(valueOf("--cd") ?? process.cwd());
if (!taskFile) emit("failed", "fake-tirion needs --prompt @file");

const task = readFileSync(taskFile, "utf8");
const target = /File to migrate: `([^`]+)`/.exec(task)?.[1];
if (!target) emit("failed", "fake-tirion could not find the file name in the task");

const path = join(cwd, target);
let source = readFileSync(path, "utf8");

if (/provide_session|settings\.Session|airflow\.api\.client|\.query\(/.test(source)) {
  emit("completed", "NEEDS HUMAN: this DAG reads or writes the metadata database directly, so a safe rewrite needs a decision.");
}

const rewrites = [
  [/^from airflow import DAG$/gm, "from airflow.sdk import DAG"],
  [/from airflow\.decorators import/g, "from airflow.sdk import"],
  [/airflow\.operators\.(?:bash_operator|bash)\b/g, "airflow.providers.standard.operators.bash"],
  [/airflow\.operators\.(?:python_operator|python)\b/g, "airflow.providers.standard.operators.python"],
  [/airflow\.operators\.(?:dummy_operator|dummy)\b/g, "airflow.providers.standard.operators.empty"],
  [/airflow\.operators\.trigger_dagrun\b/g, "airflow.providers.standard.operators.trigger_dagrun"],
  [/airflow\.sensors\.filesystem\b/g, "airflow.providers.standard.sensors.filesystem"],
  [/airflow\.sensors\.external_task\b/g, "airflow.providers.standard.sensors.external_task"],
  [/\bDummyOperator\b/g, "EmptyOperator"],
  [/\bschedule_interval=/g, "schedule="],
  [/from airflow\.datasets import Dataset/g, "from airflow.sdk import Asset"],
  [/\bDataset\b/g, "Asset"],
  [/triggering_dataset_events/g, "triggering_asset_events"],
  [/^from airflow\.utils\.dates import days_ago$/gm, "import pendulum"],
  [/days_ago\(\d+\)/g, "pendulum.datetime(2024, 1, 1)"],
  [/\{\{ next_execution_date \}\}/g, "{{ data_interval_end }}"],
  [/\{\{ execution_date/g, "{{ logical_date"],
  [/context\["execution_date"\]/g, 'context["logical_date"]'],
  [/\{\{ yesterday_ds \}\}/g, "{{ macros.ds_add(ds, -1) }}"],
  [/\{\{ prev_ds \}\}/g, "{{ macros.ds_add(ds, -1) }}"],
  [/\{\{ tomorrow_ds \}\}/g, "{{ macros.ds_add(ds, 1) }}"],
  [/default_var=/g, "default="],
];

let applied = 0;
for (const [pattern, replacement] of rewrites) {
  const next = source.replace(pattern, replacement);
  if (next !== source) applied += 1;
  source = next;
}
// A second `import pendulum` can appear when the DAG already had one.
let seenPendulum = false;
source = source
  .split("\n")
  .filter((line) => {
    if (line !== "import pendulum") return true;
    if (seenPendulum) return false;
    seenPendulum = true;
    return true;
  })
  .join("\n");

if (applied > 0) writeFileSync(path, source);
emit("completed", applied > 0 ? `Applied ${applied} rewrite rule(s) to ${target}.` : `No rewrite rule matched ${target}.`);

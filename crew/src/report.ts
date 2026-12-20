import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import type { Finding } from "./checks.ts";
import { loadConfig } from "./config.ts";
import type { CrewConfig } from "./config.ts";
import { Ledger } from "./ledger.ts";
import type { DagRow, EventRow, SessionRow } from "./ledger.ts";
import type { GateResult } from "./sonar.ts";

export interface Summary {
  total: number;
  ready: number;
  parked: number;
  skipped: number;
  /** DAGs not finished yet: queued or running. */
  pending: number;
  costUsd: number;
  /** First session start to last event, in hours. */
  hours: number;
  /** Sessions that ended as `killed`. */
  crashes: number;
}

const DIFF_LINES = 160;

function time(iso: string | null | undefined): number | undefined {
  if (!iso) return undefined;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : undefined;
}

interface Snapshot {
  dags: DagRow[];
  sessions: SessionRow[];
  events: EventRow[];
}

function snapshot(ledger: Ledger): Snapshot {
  return { dags: ledger.dags(), sessions: ledger.sessions(), events: ledger.events() };
}

/** Last moment the ledger knows about: the latest event, else the latest session boundary. */
function lastMoment(snap: Snapshot): number | undefined {
  const stamps = [
    ...snap.events.map((e) => time(e.ts)),
    ...snap.sessions.map((s) => time(s.ended_at) ?? time(s.started_at)),
  ].filter((t): t is number => t !== undefined);
  return stamps.length === 0 ? undefined : Math.max(...stamps);
}

function firstMoment(snap: Snapshot): number | undefined {
  const stamps = [...snap.sessions.map((s) => time(s.started_at)), ...snap.events.map((e) => time(e.ts))].filter(
    (t): t is number => t !== undefined,
  );
  return stamps.length === 0 ? undefined : Math.min(...stamps);
}

function summarizeSnapshot(snap: Snapshot): Summary {
  const count = (...statuses: string[]) => snap.dags.filter((d) => statuses.includes(d.status)).length;
  const first = time(snap.sessions[0]?.started_at) ?? firstMoment(snap);
  const last = lastMoment(snap);
  return {
    total: snap.dags.length,
    ready: count("ready"),
    parked: count("parked"),
    skipped: count("skipped"),
    pending: count("queued", "running"),
    costUsd: snap.dags.reduce((sum, d) => sum + d.tirion_cost_usd, 0),
    hours: first === undefined || last === undefined ? 0 : Math.max(0, last - first) / 3_600_000,
    crashes: snap.sessions.filter((s) => s.end_reason === "killed").length,
  };
}

export function summarize(ledger: Ledger): Summary {
  return summarizeSnapshot(snapshot(ledger));
}

// ---------------------------------------------------------------- helpers

/** Escape a value for HTML text and attribute positions. Everything from the ledger goes through this. */
function esc(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Only http(s) links are ever rendered as links. */
function safeUrl(url: string | null | undefined): string | undefined {
  if (!url) return undefined;
  return /^https?:\/\//i.test(url.trim()) ? url.trim() : undefined;
}

function parseJson<T>(text: string | null, fallback: T): T {
  if (!text) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

function findingsOf(text: string | null): Finding[] {
  const parsed = parseJson<unknown>(text, []);
  if (!Array.isArray(parsed)) return [];
  return parsed
    .filter((f): f is Record<string, unknown> => typeof f === "object" && f !== null)
    .map((f) => ({ check: String(f.check ?? "?"), line: Number(f.line ?? 0), message: String(f.message ?? "") }));
}

function money(usd: number): string {
  return `$${usd.toFixed(usd >= 10 ? 2 : 4)}`;
}

function duration(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return `${hours} h ${minutes % 60} min`;
}

function clock(ms: number): string {
  return new Date(ms).toISOString().slice(11, 16) + " UTC";
}

function plural(n: number, one: string, many: string): string {
  return n === 1 ? one : many;
}

function dagName(dagFile: string): string {
  return dagFile.split("/").pop() ?? dagFile;
}

function oneLine(text: string | null | undefined): string {
  return (text ?? "").replace(/\s+/g, " ").trim();
}

// ---------------------------------------------------------------- HTML

const CSS = `
:root{color-scheme:light dark;--bg:#f6f7f9;--card:#fff;--text:#1b1f24;--muted:#5d6672;--line:#dde1e6;
--green:#1a7f37;--green-bg:#dcf5e3;--amber:#9a6700;--amber-bg:#fff1c9;--red:#cf222e;--red-bg:#ffe3e5;
--grey:#8b949e;--grey-bg:#e6e9ed;--link:#0b5cd5;--add:#dcf5e3;--del:#ffe3e5;--hunk:#e2ecfb;--code:#f0f2f5}
@media (prefers-color-scheme:dark){:root{--bg:#0e1116;--card:#171b22;--text:#e6e9ee;--muted:#9aa4b2;--line:#2c333d;
--green:#56d364;--green-bg:#12301c;--amber:#e3b341;--amber-bg:#3a2d0b;--red:#ff7b72;--red-bg:#3b1519;
--grey:#8b949e;--grey-bg:#2a313b;--link:#79b0ff;--add:#12301c;--del:#3b1519;--hunk:#16263f;--code:#11151b}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--text);font:16px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
main{max-width:960px;margin:0 auto;padding:20px 16px 48px}
a{color:var(--link)}
h1{font-size:1.5rem;line-height:1.3;margin:0 0 4px}
h2{font-size:1.15rem;margin:32px 0 12px}
.sub{color:var(--muted);margin:0 0 14px}
.pills{display:flex;flex-wrap:wrap;gap:8px;margin:0 0 4px;padding:0;list-style:none}
.pill{display:inline-block;padding:3px 12px;border-radius:999px;background:var(--green-bg);color:var(--green);
text-decoration:none;font-size:.875rem;font-weight:600;border:1px solid var(--green)}
.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px;margin:24px 0 0}
.tile{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:12px 14px}
.tile b{display:block;font-size:1.6rem;line-height:1.2}
.tile span{color:var(--muted);font-size:.875rem}
.empty{color:var(--muted);font-style:italic}
details.card{background:var(--card);border:1px solid var(--line);border-radius:10px;margin:0 0 10px;border-left-width:5px}
details.card.parked{border-left-color:var(--amber)}
details.card.ready{border-left-color:var(--green)}
details.card>summary{cursor:pointer;padding:12px 14px;list-style:none}
details.card>summary::-webkit-details-marker{display:none}
details.card>summary::before{content:"\\25B8";display:inline-block;width:1.1em;color:var(--muted)}
details.card[open]>summary::before{content:"\\25BE"}
.name{font-weight:700;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;overflow-wrap:anywhere}
.reason{display:block;margin:2px 0 0 1.1em}
.facts{display:flex;flex-wrap:wrap;gap:6px 14px;margin:4px 0 0 1.1em;color:var(--muted);font-size:.875rem}
.chip{display:inline-block;padding:0 8px;border-radius:6px;font-size:.8125rem;font-weight:600;background:var(--grey-bg);color:var(--text)}
.chip.ok{background:var(--green-bg);color:var(--green)}
.chip.bad{background:var(--red-bg);color:var(--red)}
.body{padding:0 14px 14px;border-top:1px solid var(--line)}
.body h3{font-size:.8125rem;text-transform:uppercase;letter-spacing:.04em;color:var(--muted);margin:14px 0 6px}
.body ul{margin:0;padding-left:20px}
.guess{white-space:pre-wrap;overflow-wrap:anywhere;margin:0}
pre.diff{margin:0;padding:8px 0;background:var(--code);border:1px solid var(--line);border-radius:8px;overflow-x:auto;
font:12.5px/1.45 ui-monospace,SFMono-Regular,Menlo,monospace}
pre.diff span{display:block;padding:0 10px;white-space:pre}
.add{background:var(--add)}.del{background:var(--del)}.hunk{background:var(--hunk);color:var(--muted)}.meta{color:var(--muted)}
.tl{position:relative;background:var(--card);border:1px solid var(--line);border-radius:10px;padding:12px 14px}
.tl-row{margin:0 0 10px}
.tl-label{font-size:.8125rem;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;overflow-wrap:anywhere}
.tl-track{position:relative;height:14px;background:var(--grey-bg);border-radius:7px;margin-top:2px}
.tl-bar{position:absolute;top:0;bottom:0;border-radius:7px;min-width:6px}
.tl-bar.ready{background:var(--green)}.tl-bar.parked{background:var(--amber)}.tl-bar.other{background:var(--grey)}
.tl-rows{position:relative}
.tl-over{position:absolute;inset:0;pointer-events:none}
.tl-wait{position:absolute;top:0;bottom:0;background:var(--grey);opacity:.35;border-radius:4px}
.tl-mark{position:absolute;top:-4px;bottom:-4px;width:3px;margin-left:-1px;background:var(--red);border-radius:2px;pointer-events:auto}
.tl-axis{display:flex;justify-content:space-between;color:var(--muted);font-size:.8125rem;margin-top:6px}
.legend{display:flex;flex-wrap:wrap;gap:6px 16px;color:var(--muted);font-size:.8125rem;margin:10px 0 0}
.legend i{display:inline-block;width:12px;height:12px;border-radius:3px;margin-right:5px;vertical-align:-1px}
.summary{margin:20px 0 0;font-size:1.0625rem}
.badge{display:inline-block;padding:0 7px;margin-right:6px;border-radius:6px;font-size:.6875rem;font-weight:700;
text-transform:uppercase;letter-spacing:.04em;background:var(--amber-bg);color:var(--amber);border:1px solid var(--amber);vertical-align:1px}
details.prs{margin:0 0 14px}
details.prs>summary{cursor:pointer;font-weight:600;padding:4px 0}
details.prs .pills{margin-top:8px}
details.raw{margin-top:14px}
details.raw>summary{cursor:pointer;color:var(--muted);font-size:.875rem}
footer{margin-top:36px;color:var(--muted);font-size:.8125rem}
@media (max-width:520px){main{padding:14px 10px 36px}h1{font-size:1.3rem}.tile b{font-size:1.35rem}}
`;

function prPill(row: DagRow): string {
  const url = safeUrl(row.pr_url);
  return url ? `<a class="pill" href="${esc(url)}">${esc(dagName(row.dag_file).replace(/\.py$/, ""))} &rarr; PR</a>` : "";
}

function gateChip(row: DagRow): string {
  const gate = parseJson<GateResult | undefined>(row.sonar, undefined);
  if (!gate) return `<span class="chip">SonarQube: not run</span>`;
  const cls = gate.status === "OK" ? "ok" : gate.status === "ERROR" || gate.status === "SCAN_FAILED" ? "bad" : "";
  const label = gate.status === "SKIPPED" ? "SonarQube: not configured" : `SonarQube gate: ${esc(gate.status)}`;
  const url = safeUrl(gate.url);
  return url
    ? `<a class="chip ${cls}" href="${esc(url)}">${label}</a>`
    : `<span class="chip ${cls}">${label}</span>`;
}

/** "official Airflow 3 version: found / not found", only for the example DAGs the crew looked up. */
function officialChip(row: DagRow): string {
  if (row.official_path === null) return "";
  return row.official_path === ""
    ? `<span class="chip">official Airflow 3 version: not found</span>`
    : `<span class="chip ok">official Airflow 3 version: found</span>`;
}

interface CiRecord {
  status?: string;
  url?: string;
  durationMs?: number;
  detail?: string;
}

/** The CI result and how long it took; "not run" for a DAG with a PR that never got that far. */
function ciChip(row: DagRow): string {
  const ci = parseJson<CiRecord | undefined>(row.ci, undefined);
  if (!ci) return row.pr_url ? `<span class="chip">CI: not run</span>` : "";
  const took = typeof ci.durationMs === "number" ? ` (${esc(duration(ci.durationMs))})` : "";
  const label =
    ci.status === "success"
      ? `CI passed${took}`
      : ci.status === "timeout"
        ? `CI timed out${took}`
        : `CI failed${took}`;
  const cls = ci.status === "success" ? "ok" : "bad";
  const url = safeUrl(ci.url);
  return url ? `<a class="chip ${cls}" href="${esc(url)}">${label}</a>` : `<span class="chip ${cls}">${label}</span>`;
}

function diffHtml(diff: string | null): string {
  if (!diff) return `<p class="empty">No diff recorded.</p>`;
  const lines = diff.replace(/\n$/, "").split("\n");
  const shown = lines.slice(0, DIFF_LINES).map((line) => {
    let cls = "";
    if (/^(diff |index |\+\+\+ |--- )/.test(line)) cls = "meta";
    else if (line.startsWith("@@")) cls = "hunk";
    else if (line.startsWith("+")) cls = "add";
    else if (line.startsWith("-")) cls = "del";
    return `<span${cls ? ` class="${cls}"` : ""}>${esc(line) || " "}</span>`;
  });
  const more =
    lines.length > DIFF_LINES
      ? `<p class="empty">${lines.length - DIFF_LINES} more diff lines not shown (first ${DIFF_LINES} of ${lines.length}).</p>`
      : "";
  return `<pre class="diff">${shown.join("")}</pre>${more}`;
}

interface ParkText {
  /** What to show as the reason. */
  text: string;
  /** The reason started with "NEEDS HUMAN: " (stripped from `text`). */
  needsHuman: boolean;
  /** Raw text behind a shortened "crew error:" reason. */
  raw?: string;
}

const NEEDS_HUMAN = /^NEEDS HUMAN:\s*/i;

/** One short sentence for a "crew error: ..." park reason; the raw text stays available separately. */
function crewErrorSentence(raw: string): string {
  // The ledger text is cut at the front of the duration ("fter 46s"), so match without the leading "a".
  const secs = /(?:^|[^a-z])a?fter (\d+(?:\.\d+)?) ?s\b/i.exec(raw);
  const after = secs ? ` after ${secs[1]} s` : "";
  if (/did not produce a usable result/i.test(raw)) return `Tirion stopped without a usable fix${after}`;
  if (/^crew error:\s*Tirion failed/i.test(raw)) return `Tirion failed on this file${after}`;
  return "The crew hit an error on this file";
}

function parkText(reason: string | null | undefined): ParkText {
  const text = oneLine(reason);
  if (text === "") return { text: "No reason recorded.", needsHuman: false };
  const human = NEEDS_HUMAN.exec(text);
  if (human) return { text: text.slice(human[0].length) || "No reason recorded.", needsHuman: true };
  if (/^crew error:/i.test(text)) return { text: crewErrorSentence(text), needsHuman: false, raw: text };
  return { text, needsHuman: false };
}

function needsYouCard(row: DagRow, id: string): string {
  const park = parkText(row.park_reason);
  const guess = (row.best_guess ?? "").trim().replace(NEEDS_HUMAN, "");
  const badge = park.needsHuman ? `<span class="badge">needs human</span>` : "";
  const rawHtml = park.raw
    ? `<details class="raw"><summary>Raw error text</summary><p class="guess">${esc(park.raw)}</p></details>`
    : "";
  return `<details class="card parked" id="${id}">
<summary><span class="name">${esc(dagName(row.dag_file))}</span><span class="reason">${badge}${esc(park.text)}</span></summary>
<div class="body"><h3>The agent's best guess</h3>${
    guess ? `<p class="guess">${esc(guess)}</p>` : `<p class="empty">The agent left no guess.</p>`
  }${rawHtml}<h3>Where</h3><p class="guess">${esc(row.dag_file)}${row.branch ? ` on branch ${esc(row.branch)}` : ""}</p>${
    officialChip(row) + ciChip(row) !== "" ? `<h3>Checks</h3><p class="facts" style="margin-left:0">${officialChip(row)}${ciChip(row)}</p>` : ""
  }</div>
</details>`;
}

function readyCard(row: DagRow, id: string): string {
  const before = findingsOf(row.findings_before);
  const url = safeUrl(row.pr_url);
  const ruff = `Ruff AIR: ${esc(row.ruff_before ?? "?")} &rarr; ${esc(row.ruff_after ?? "?")}`;
  const cost =
    money(row.tirion_cost_usd) +
    (row.tirion_covered_usd > 0 ? ` (${money(row.tirion_covered_usd)} covered by the Claude plan)` : "");
  const broke =
    before.length === 0
      ? `<p class="empty">No findings recorded.</p>`
      : `<ul>${before.map((f) => `<li><code>${esc(f.check)}</code> line ${esc(f.line)}: ${esc(f.message)}</li>`).join("")}</ul>`;
  return `<details class="card ready" id="${id}">
<summary><span class="name">${esc(dagName(row.dag_file))}</span>
<span class="facts"><span>${ruff}</span>${gateChip(row)}${ciChip(row)}${officialChip(row)}<span>${esc(row.passes)} ${plural(row.passes, "pass", "passes")}</span><span>${esc(money(row.tirion_cost_usd))}</span>${
    url ? `<a href="${esc(url)}">pull request</a>` : `<span>no PR (local branch ${esc(row.branch ?? "?")})</span>`
  }</span></summary>
<div class="body"><h3>What broke under Airflow 3</h3>${broke}
<h3>Evidence</h3><ul><li>${ruff}</li><li>${gateChip(row)}</li>${ciChip(row) ? `<li>${ciChip(row)}</li>` : ""}${officialChip(row) ? `<li>${officialChip(row)}</li>` : ""}<li>Passes: ${esc(row.passes)}</li><li>Tirion cost: ${esc(cost)}</li></ul>
<h3>Diff</h3>${diffHtml(row.diff)}</div>
</details>`;
}

interface Mark {
  at: number;
  label: string;
}

function timelineHtml(snap: Snapshot): string {
  const started = snap.dags.filter((d) => time(d.started_at) !== undefined);
  if (started.length === 0) return `<p class="empty">No DAG has started yet.</p>`;

  const waits = snap.events
    .filter((e) => e.kind === "rate-limited" || e.kind === "provider-retry")
    .map((e) => {
      const at = time(e.ts) ?? 0;
      const ms = Number((e.data as { waitMs?: unknown } | null)?.waitMs ?? 0);
      return { at, end: at + (Number.isFinite(ms) ? Math.max(0, ms) : 0), dag: e.dag_file, provider: e.kind === "provider-retry" };
    });

  const marks: Mark[] = [];
  for (const session of snap.sessions.filter((s) => s.end_reason === "killed")) {
    const own = snap.events.filter((e) => e.session_id === session.session_id).map((e) => time(e.ts) ?? 0);
    const diedAt = own.length > 0 ? Math.max(...own) : (time(session.started_at) ?? 0);
    marks.push({ at: diedAt, label: `crash at ${clock(diedAt)}` });
  }
  for (const event of snap.events.filter((e) => e.kind === "resume")) {
    const at = time(event.ts) ?? 0;
    marks.push({ at, label: `resume at ${clock(at)}` });
  }

  const start = firstMoment(snap) ?? Math.min(...started.map((d) => time(d.started_at) ?? 0));
  const last = lastMoment(snap) ?? start;
  const end = Math.max(
    last,
    start + 1000,
    ...started.map((d) => time(d.finished_at) ?? 0),
    ...waits.map((w) => Math.min(w.end, last)),
  );
  const span = end - start;
  const pct = (ms: number) => Math.min(100, Math.max(0, ((ms - start) / span) * 100));

  const rows = started
    .map((d) => {
      const from = time(d.started_at) ?? start;
      const to = time(d.finished_at) ?? end;
      const cls = d.status === "ready" ? "ready" : d.status === "parked" ? "parked" : "other";
      const left = pct(from);
      const width = Math.max(0.8, pct(to) - left);
      return `<div class="tl-row"><div class="tl-label">${esc(dagName(d.dag_file))} <span class="sub">${esc(d.status)}, ${esc(duration(to - from))}</span></div>
<div class="tl-track"><div class="tl-bar ${cls}" style="left:${left.toFixed(2)}%;width:${width.toFixed(2)}%"></div></div></div>`;
    })
    .join("\n");

  const bands = waits
    .map((w) => {
      const left = pct(w.at);
      const width = Math.max(0.8, pct(Math.min(w.end, end)) - left);
      const title = `${w.provider ? "provider outage" : "plan usage limit"}: waited ${duration(w.end - w.at)}${w.dag ? ` on ${dagName(w.dag)}` : ""}`;
      return `<div class="tl-wait" style="left:${left.toFixed(2)}%;width:${width.toFixed(2)}%" title="${esc(title)}"></div>`;
    })
    .join("");
  const ticks = marks
    .map((m) => `<div class="tl-mark" style="left:${pct(m.at).toFixed(2)}%" title="${esc(m.label)}"></div>`)
    .join("");

  return `<div class="tl">
<div class="tl-rows">
${rows}
<div class="tl-over">${bands}${ticks}</div></div>
<div class="tl-axis"><span>${esc(clock(start))}</span><span>${esc(duration(span))}</span><span>${esc(clock(end))}</span></div>
<div class="legend"><span><i style="background:var(--green)"></i>ready</span><span><i style="background:var(--amber)"></i>parked</span>
<span><i style="background:var(--red)"></i>crash or resume (${marks.length})</span>
<span><i style="background:var(--grey);opacity:.5"></i>waiting on a plan usage limit or provider outage (${waits.length})</span></div>
</div>`;
}

function headline(s: Summary): string {
  return `<strong>${s.ready} of ${s.total} DAGs ready to merge</strong>, ${s.parked} need you, ${s.skipped} skipped.`;
}

function pendingNote(s: Summary): string {
  return s.pending > 0 ? ` ${s.pending} still pending.` : "";
}

function hoursText(hours: number): string {
  return hours > 0 && hours < 0.1 ? "<0.1" : hours.toFixed(1);
}

interface Stats {
  /** DAGs with a pull request. */
  prs: number;
  gatesPassed: number;
  ciPassed: number;
  /** provider-retry events: outages the crew waited out. */
  outages: number;
  /** Cost covered by the Claude plan. */
  covered: number;
  /** Cost not covered by the plan. */
  extra: number;
  /** DAGs the crew looked up an official Airflow 3 file for (the airflow_examples ones). */
  examples: number;
  /** Example DAGs that have an official Airflow 3 version to compare against. */
  comparable: number;
}

function nightStats(snap: Snapshot): Stats {
  const cost = snap.dags.reduce((sum, d) => sum + d.tirion_cost_usd, 0);
  const covered = snap.dags.reduce((sum, d) => sum + d.tirion_covered_usd, 0);
  const examples = snap.dags.filter((d) => d.official_path !== null);
  return {
    prs: snap.dags.filter((d) => safeUrl(d.pr_url) !== undefined).length,
    gatesPassed: snap.dags.filter((d) => parseJson<GateResult | undefined>(d.sonar, undefined)?.status === "OK").length,
    ciPassed: snap.dags.filter((d) => parseJson<CiRecord | undefined>(d.ci, undefined)?.status === "success").length,
    outages: snap.events.filter((e) => e.kind === "provider-retry").length,
    covered,
    extra: Math.max(0, cost - covered),
    examples: examples.length,
    comparable: examples.filter((d) => d.official_path !== "").length,
  };
}

/** Whole-dollar-and-cents amount for a tile; "$0" for nothing. */
function tileMoney(usd: number): string {
  return usd < 0.005 ? "$0" : `$${usd.toFixed(2)}`;
}

/** Two or three plain sentences about the night. Numbers only, so nothing here needs escaping. */
function nightSummary(s: Summary, st: Stats): string {
  const went = `Over ${esc(hoursText(s.hours))} hours unattended, the crew went through ${s.total} ${plural(s.total, "DAG", "DAGs")}: ${s.ready} migrated and passed their checks, ${s.parked} ${plural(s.parked, "needs", "need")} a human decision and ${s.skipped} ${plural(s.skipped, "was", "were")} skipped.`;
  const outages = st.outages > 0 ? ` and waited out ${st.outages} provider ${plural(st.outages, "outage", "outages")}` : "";
  const opened = `It opened ${st.prs} pull ${plural(st.prs, "request", "requests")}${outages}, but it never merges, so nothing lands until you merge it.`;
  const next =
    s.pending > 0
      ? `${s.pending} ${plural(s.pending, "DAG is", "DAGs are")} still pending.`
      : s.parked > 0
        ? `Start with "Needs you" below; the rest can be reviewed and merged when you are ready.`
        : `Nothing needs you, so the pull requests below are ready for review.`;
  return `${went} ${opened} ${next}`;
}

export function renderHtml(ledger: Ledger): string {
  const snap = snapshot(ledger);
  const s = summarizeSnapshot(snap);
  const ids = new Map(snap.dags.map((d, i) => [d.dag_file, `dag-${i}`]));
  const parked = snap.dags.filter((d) => d.status === "parked");
  const ready = snap.dags.filter((d) => d.status === "ready");
  const st = nightStats(snap);
  const span = s.hours * 3_600_000;

  const pills = ready.map(prPill).filter((p) => p !== "");
  const prLinks =
    pills.length > 0
      ? `<details class="prs"><summary>Pull requests (${pills.length})</summary><ul class="pills">${pills.map((p) => `<li>${p}</li>`).join("")}</ul></details>\n`
      : "";
  const tile = (value: string, label: string) => `<div class="tile"><b>${value}</b><span>${label}</span></div>`;
  const tiles = [
    tile(esc(hoursText(s.hours)), `hours unattended${span > 0 && s.hours < 0.1 ? ` (${esc(duration(span))})` : ""}`),
    tile(String(st.prs), plural(st.prs, "PR opened", "PRs opened")),
    tile(String(st.gatesPassed), plural(st.gatesPassed, "SonarQube gate passed", "SonarQube gates passed")),
    tile(String(st.ciPassed), plural(st.ciPassed, "CI run passed", "CI runs passed")),
    tile(String(st.outages), plural(st.outages, "provider outage survived", "provider outages survived")),
    tile("0", "merges by the crew"),
    tile(tileMoney(st.covered), `of plan usage, ${tileMoney(st.extra)} extra`),
    ...(s.crashes > 0 ? [tile(String(s.crashes), `${plural(s.crashes, "crash", "crashes")} survived`)] : []),
    ...(st.examples > 0
      ? [tile(String(st.comparable), `had an official Airflow 3 version to compare against${st.comparable < st.examples ? ` (of ${st.examples} example DAGs)` : ""}`)]
      : []),
  ];

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>DAGshift morning report: ${s.ready} of ${s.total} DAGs ready</title>
<style>${CSS}</style>
</head>
<body>
<main>
<h1>${headline(s)}</h1>
<section class="tiles" aria-label="Night in numbers">
${tiles.join("\n")}
</section>
<p class="summary">${nightSummary(s, st)}</p>

<h2>Needs you (${parked.length})</h2>
${parked.length === 0 ? `<p class="empty">Nothing needs you.</p>` : parked.map((d) => needsYouCard(d, ids.get(d.dag_file) ?? "")).join("\n")}

<h2>Ready to merge (${ready.length})</h2>
${prLinks}${ready.length === 0 ? `<p class="empty">Nothing is ready yet.</p>` : ready.map((d) => readyCard(d, ids.get(d.dag_file) ?? "")).join("\n")}

<h2>Night timeline</h2>
${timelineHtml(snap)}

<footer>Built from the crew ledger only. The crew opens pull requests and never merges them.</footer>
</main>
</body>
</html>
`;
}

// ---------------------------------------------------------------- Markdown

/** Escape text for a GitHub issue: no HTML, links, mentions or formatting from ledger values. */
function md(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/@/g, "&#64;")
    .replace(/[\\`*_{}[\]()#+!|~]/g, (c) => `\\${c}`);
}

export function renderMarkdown(ledger: Ledger): string {
  const snap = snapshot(ledger);
  const s = summarizeSnapshot(snap);
  const parked = snap.dags.filter((d) => d.status === "parked");
  const ready = snap.dags.filter((d) => d.status === "ready");

  const needs = parked.map((d) => {
    const reason = oneLine(d.park_reason) || "no reason recorded";
    const guess = oneLine(d.best_guess);
    const showGuess = guess !== "" && guess !== oneLine(d.park_reason);
    return `- \`${dagName(d.dag_file).replace(/`/g, "'")}\`: ${md(reason)}${showGuess ? `\n  - Best guess: ${md(guess.slice(0, 300))}` : ""}`;
  });
  const done = ready.map((d) => {
    const url = safeUrl(d.pr_url);
    const name = `\`${dagName(d.dag_file).replace(/`/g, "'")}\``;
    const ruff = `Ruff AIR ${d.ruff_before ?? "?"} → ${d.ruff_after ?? "?"}`;
    return `- ${url ? `[${name}](${url.replace(/[()\s]/g, encodeURIComponent)})` : name}: ${ruff}, ${d.passes} ${plural(d.passes, "pass", "passes")}`;
  });

  return [
    `${headline(s).replace(/<\/?strong>/g, "**")}${pendingNote(s)}`,
    "",
    `## Needs you (${parked.length})`,
    "",
    ...(needs.length > 0 ? needs : ["Nothing needs you."]),
    "",
    `## Ready to merge (${ready.length})`,
    "",
    ...(done.length > 0 ? done : ["Nothing is ready yet."]),
    "",
    `The crew merged nothing. ${hoursText(s.hours)} hours unattended, ${s.crashes} ${plural(s.crashes, "crash", "crashes")} survived, Tirion cost ${money(s.costUsd)}.`,
    "",
  ].join("\n");
}

// ---------------------------------------------------------------- output

/** Write `<stateDir>/report/index.html` and `summary.md`; returns their paths. */
export function writeReport(config: CrewConfig, ledger: Ledger): { html: string; markdown: string } {
  const dir = join(config.stateDir, "report");
  mkdirSync(dir, { recursive: true });
  const html = join(dir, "index.html");
  const markdown = join(dir, "summary.md");
  writeFileSync(html, renderHtml(ledger));
  writeFileSync(markdown, renderMarkdown(ledger));
  return { html, markdown };
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
  const config = loadConfig();
  const ledger = new Ledger(join(config.stateDir, "crew.sqlite"), { echo: false });
  try {
    const paths = writeReport(config, ledger);
    console.log(`wrote ${paths.html}\nwrote ${paths.markdown}`);
  } finally {
    ledger.close();
  }
}

import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

export type DagStatus = "queued" | "running" | "ready" | "parked" | "skipped";

export interface SessionRow {
  session_id: string;
  pid: number;
  started_at: string;
  ended_at: string | null;
  end_reason: string | null;
}

export interface DagRow {
  dag_file: string;
  rank: number;
  risk: number | null;
  status: DagStatus;
  passes: number;
  branch: string | null;
  pr_url: string | null;
  park_reason: string | null;
  best_guess: string | null;
  findings_before: string | null;
  findings_after: string | null;
  ruff_before: number | null;
  ruff_after: number | null;
  sonar: string | null;
  diff: string | null;
  /** Official Airflow 3 file of the same example: null = not an example DAG, "" = looked and not found, else its path. */
  official_path: string | null;
  /** JSON of the CI result (status, url, durationMs, detail), or null when CI was not waited for. */
  ci: string | null;
  tirion_cost_usd: number;
  /** Part of tirion_cost_usd covered by the Claude plan. */
  tirion_covered_usd: number;
  started_at: string | null;
  finished_at: string | null;
}

export interface EventRow {
  id: number;
  ts: string;
  session_id: string | null;
  dag_file: string | null;
  agent: string;
  kind: string;
  message: string;
  data: unknown;
}

export interface CheckpointRecord {
  dagFile: string;
  workflowRunId: string;
  superstep: number;
  completed: string[];
  next: string[];
  checkpoint: unknown;
}

export interface QueuedExtra {
  status?: DagStatus;
  /** JSON text of the findings recorded before migration. */
  findingsBefore?: string;
  ruffBefore?: number;
  parkReason?: string;
}

export interface LedgerOptions {
  /** Print each logged event to stdout (default true). */
  echo?: boolean;
}

const UPDATABLE = new Set<string>([
  "rank",
  "risk",
  "status",
  "passes",
  "branch",
  "pr_url",
  "park_reason",
  "best_guess",
  "findings_before",
  "findings_after",
  "ruff_before",
  "ruff_after",
  "sonar",
  "diff",
  "official_path",
  "ci",
  "tirion_cost_usd",
  "tirion_covered_usd",
  "started_at",
  "finished_at",
]);

const SCHEMA = `
CREATE TABLE IF NOT EXISTS sessions (
  session_id TEXT PRIMARY KEY,
  pid INTEGER NOT NULL,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  end_reason TEXT
);
CREATE TABLE IF NOT EXISTS dags (
  dag_file TEXT PRIMARY KEY,
  rank INTEGER NOT NULL,
  risk INTEGER,
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'running', 'ready', 'parked', 'skipped')),
  passes INTEGER NOT NULL DEFAULT 0,
  branch TEXT,
  pr_url TEXT,
  park_reason TEXT,
  best_guess TEXT,
  findings_before TEXT,
  findings_after TEXT,
  ruff_before INTEGER,
  ruff_after INTEGER,
  sonar TEXT,
  diff TEXT,
  official_path TEXT,
  ci TEXT,
  tirion_cost_usd REAL NOT NULL DEFAULT 0,
  tirion_covered_usd REAL NOT NULL DEFAULT 0,
  started_at TEXT,
  finished_at TEXT
);
CREATE TABLE IF NOT EXISTS checkpoints (
  dag_file TEXT PRIMARY KEY,
  workflow_run_id TEXT NOT NULL,
  superstep INTEGER NOT NULL,
  completed TEXT NOT NULL,
  next TEXT NOT NULL,
  checkpoint TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL,
  session_id TEXT,
  dag_file TEXT,
  agent TEXT NOT NULL,
  kind TEXT NOT NULL,
  message TEXT NOT NULL,
  data TEXT
);
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT
);
`;

function now(): string {
  return new Date().toISOString();
}

function rows<T>(value: unknown): T[] {
  return (value as unknown[]).map((row) => ({ ...(row as object) }) as T);
}

export class Ledger {
  private db: DatabaseSync;
  private echo: boolean;
  private sessionId: string | null = null;

  constructor(path: string, options: LedgerOptions = {}) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.echo = options.echo ?? true;
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("PRAGMA synchronous = FULL");
    this.db.exec(SCHEMA);
    // Ledgers made before tirion_covered_usd existed get the column added.
    const columns = rows<{ name: string }>(this.db.prepare("PRAGMA table_info(dags)").all());
    if (!columns.some((c) => c.name === "tirion_covered_usd")) {
      this.db.exec("ALTER TABLE dags ADD COLUMN tirion_covered_usd REAL NOT NULL DEFAULT 0");
    }
    for (const added of ["official_path", "ci"]) {
      if (!columns.some((c) => c.name === added)) this.db.exec(`ALTER TABLE dags ADD COLUMN ${added} TEXT`);
    }
  }

  /** Start a session. Any earlier session with no end time is marked `killed` and a `resume` event is logged. */
  startSession(): string {
    const stale = rows<SessionRow>(this.db.prepare("SELECT * FROM sessions WHERE ended_at IS NULL").all());
    const ts = now();
    this.db.prepare("UPDATE sessions SET ended_at = ?, end_reason = 'killed' WHERE ended_at IS NULL").run(ts);
    const id = randomUUID();
    this.db.prepare("INSERT INTO sessions (session_id, pid, started_at) VALUES (?, ?, ?)").run(id, process.pid, ts);
    this.sessionId = id;
    if (stale.length > 0) {
      this.log("ledger", null, "resume", `previous session(s) ended without endSession: ${stale.length}`, {
        killed: stale.map((s) => s.session_id),
      });
    }
    return id;
  }

  endSession(reason: string): void {
    if (!this.sessionId) return;
    this.db
      .prepare("UPDATE sessions SET ended_at = ?, end_reason = ? WHERE session_id = ?")
      .run(now(), reason, this.sessionId);
    this.sessionId = null;
  }

  sessions(): SessionRow[] {
    return rows<SessionRow>(this.db.prepare("SELECT * FROM sessions ORDER BY started_at, rowid").all());
  }

  log(agent: string, dagFile: string | null, kind: string, message: string, data?: unknown): void {
    const ts = now();
    this.db
      .prepare("INSERT INTO events (ts, session_id, dag_file, agent, kind, message, data) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(ts, this.sessionId, dagFile, agent, kind, message, data === undefined ? null : JSON.stringify(data));
    if (this.echo) console.log(`${ts} [${agent}] ${dagFile ?? "-"} ${kind}: ${message}`);
  }

  events(filter: { dagFile?: string; limit?: number } = {}): EventRow[] {
    const where = filter.dagFile === undefined ? "" : "WHERE dag_file = ?";
    const limit = filter.limit === undefined ? "" : `LIMIT ${Math.max(0, Math.floor(filter.limit))}`;
    const sql = `SELECT * FROM events ${where} ORDER BY id ${limit}`;
    const stmt = this.db.prepare(sql);
    const found = rows<Omit<EventRow, "data"> & { data: string | null }>(
      filter.dagFile === undefined ? stmt.all() : stmt.all(filter.dagFile),
    );
    return found.map((row) => ({ ...row, data: row.data === null ? null : JSON.parse(row.data) }));
  }

  /** Run `fn` inside one transaction: commit when it returns, roll back when it throws. */
  transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  /** Insert a DAG (queued unless `status` says otherwise); an existing row is never overwritten. */
  upsertQueued(dagFile: string, rank: number, risk: number | null = null, extra: QueuedExtra = {}): void {
    this.db
      .prepare(
        `INSERT INTO dags (dag_file, rank, risk, status, findings_before, ruff_before, park_reason)
         VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(dag_file) DO NOTHING`,
      )
      .run(
        dagFile,
        rank,
        risk,
        extra.status ?? "queued",
        extra.findingsBefore ?? null,
        extra.ruffBefore ?? null,
        extra.parkReason ?? null,
      );
  }

  update(dagFile: string, partial: Partial<Omit<DagRow, "dag_file">>): void {
    const entries = Object.entries(partial).filter(([, value]) => value !== undefined);
    if (entries.length === 0) return;
    for (const [key] of entries) {
      if (!UPDATABLE.has(key)) throw new Error(`cannot update dags.${key}`);
    }
    const sets = entries.map(([key]) => `${key} = ?`).join(", ");
    const values = entries.map(([, value]) => value as string | number | null);
    this.db.prepare(`UPDATE dags SET ${sets} WHERE dag_file = ?`).run(...values, dagFile);
  }

  addCost(dagFile: string, usd: number, coveredUsd = 0): void {
    this.db
      .prepare(
        "UPDATE dags SET tirion_cost_usd = tirion_cost_usd + ?, tirion_covered_usd = tirion_covered_usd + ? WHERE dag_file = ?",
      )
      .run(usd, coveredUsd, dagFile);
  }

  dag(dagFile: string): DagRow | undefined {
    const row = this.db.prepare("SELECT * FROM dags WHERE dag_file = ?").get(dagFile);
    return row === undefined ? undefined : ({ ...row } as unknown as DagRow);
  }

  dags(): DagRow[] {
    return rows<DagRow>(this.db.prepare("SELECT * FROM dags ORDER BY rank, dag_file").all());
  }

  /** A `running` DAG first (resume), otherwise the lowest-ranked `queued` one. */
  nextDag(): DagRow | undefined {
    const running = this.db.prepare("SELECT * FROM dags WHERE status = 'running' ORDER BY rank, dag_file LIMIT 1").get();
    if (running !== undefined) return { ...running } as unknown as DagRow;
    const queued = this.db.prepare("SELECT * FROM dags WHERE status = 'queued' ORDER BY rank, dag_file LIMIT 1").get();
    return queued === undefined ? undefined : ({ ...queued } as unknown as DagRow);
  }

  saveCheckpoint(record: CheckpointRecord): void {
    this.db
      .prepare(
        `INSERT INTO checkpoints (dag_file, workflow_run_id, superstep, completed, next, checkpoint, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(dag_file) DO UPDATE SET
           workflow_run_id = excluded.workflow_run_id,
           superstep = excluded.superstep,
           completed = excluded.completed,
           next = excluded.next,
           checkpoint = excluded.checkpoint,
           updated_at = excluded.updated_at`,
      )
      .run(
        record.dagFile,
        record.workflowRunId,
        record.superstep,
        JSON.stringify(record.completed),
        JSON.stringify(record.next),
        JSON.stringify(record.checkpoint ?? null),
        now(),
      );
  }

  checkpoint(dagFile: string): CheckpointRecord | undefined {
    const row = this.db.prepare("SELECT * FROM checkpoints WHERE dag_file = ?").get(dagFile) as
      | Record<string, string | number>
      | undefined;
    if (row === undefined) return undefined;
    return {
      dagFile: String(row.dag_file),
      workflowRunId: String(row.workflow_run_id),
      superstep: Number(row.superstep),
      completed: JSON.parse(String(row.completed)) as string[],
      next: JSON.parse(String(row.next)) as string[],
      checkpoint: JSON.parse(String(row.checkpoint)),
    };
  }

  clearCheckpoint(dagFile: string): void {
    this.db.prepare("DELETE FROM checkpoints WHERE dag_file = ?").run(dagFile);
  }

  getMeta(key: string): string | undefined {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | undefined;
    return row?.value;
  }

  setMeta(key: string, value: string): void {
    this.db
      .prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(key, value);
  }

  close(): void {
    this.db.close();
  }
}

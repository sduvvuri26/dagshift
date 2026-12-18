import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";

const CAPTURE_CAP = 2 * 1024 * 1024;

export interface ExecOptions {
  cwd?: string;
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
  input?: string;
}

export interface ExecResult {
  /** Exit code, or -1 when the process could not start or was killed by a signal. */
  code: number;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  ms: number;
}

function append(current: string, chunk: string): string {
  if (current.length >= CAPTURE_CAP) return current;
  return (current + chunk).slice(0, CAPTURE_CAP);
}

/** Run a command. Never throws: failures to start show up as code -1 with the reason in stderr. */
export function exec(cmd: string, args: string[] = [], options: ExecOptions = {}): Promise<ExecResult> {
  return new Promise((resolve) => {
    const started = Date.now();
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    let timer: NodeJS.Timeout | undefined;

    const finish = (code: number, signal: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({ code, signal, stdout, stderr, timedOut, ms: Date.now() - started });
    };

    let child: ChildProcess;
    try {
      child = spawn(cmd, args, {
        cwd: options.cwd,
        env: options.env ? { ...process.env, ...options.env } : process.env,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (err) {
      stderr = err instanceof Error ? err.message : String(err);
      finish(-1, null);
      return;
    }

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout = append(stdout, chunk);
    });
    child.stderr?.on("data", (chunk: string) => {
      stderr = append(stderr, chunk);
    });
    child.on("error", (err) => {
      stderr = append(stderr, err.message);
      finish(-1, null);
    });
    child.on("close", (code, signal) => {
      finish(code ?? -1, signal);
    });

    child.stdin?.on("error", () => {
      // The child may exit before reading its input; the exit code reports that.
    });
    child.stdin?.end(options.input ?? "");

    if (options.timeoutMs !== undefined && options.timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
      }, options.timeoutMs);
    }
  });
}

/** Like exec, but throws with the tail of stderr when the command does not exit 0. */
export async function mustExec(cmd: string, args: string[] = [], options: ExecOptions = {}): Promise<ExecResult> {
  const result = await exec(cmd, args, options);
  if (result.code !== 0) {
    const tail = result.stderr.trim().slice(-2000);
    const why = result.timedOut ? "timed out" : `exited ${result.code}`;
    throw new Error(`${cmd} ${args.join(" ")} ${why}: ${tail}`);
  }
  return result;
}

/** Split a command template on whitespace and fill {name} placeholders; unknown ones stay as written. */
export function fillCommand(template: string, values: Record<string, string | number>): string[] {
  return template
    .trim()
    .split(/\s+/)
    .filter((part) => part.length > 0)
    .map((part) =>
      part.replace(/\{(\w+)\}/g, (whole, name: string) =>
        Object.prototype.hasOwnProperty.call(values, name) ? String(values[name]) : whole,
      ),
    );
}

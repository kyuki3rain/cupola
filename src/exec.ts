import { type ChildProcess, spawn } from "node:child_process";

/** Every program Cupola started that may still run, so a stop can take them all down. */
const live = new Set<{ child: ChildProcess; group: boolean }>();

/** Keeps track of a started program until it exits; a group is stopped with all it started. */
export function track(child: ChildProcess, group: boolean): void {
  const entry = { child, group };
  live.add(entry);
  child.once("exit", () => live.delete(entry));
}

/** Stops every program still running that Cupola started. */
export function stopAll(): void {
  for (const { child, group } of live) {
    try {
      if (group && child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
      else child.kill("SIGKILL");
    } catch {}
  }
  live.clear();
}

export interface Ran {
  code: number;
  stdout: string;
  stderr: string;
}

export interface RunOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  input?: string;
  timeoutMs?: number;
  /** Run in a process group of its own, so that stopping it stops what it started too. */
  group?: boolean;
}

/** Runs a program without a shell and collects its output. Never throws for a non-zero exit. */
export function run(cmd: string, args: string[], opts: RunOptions = {}): Promise<Ran> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: { ...process.env, ...opts.env },
      stdio: [opts.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      detached: opts.group ?? false,
    });
    track(child, opts.group ?? false);
    let stdout = "";
    let stderr = "";
    const timer =
      opts.timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            if (opts.group && child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
            else child.kill();
          }, opts.timeoutMs);
    child.stdout?.on("data", (d) => {
      stdout += d;
    });
    child.stderr?.on("data", (d) => {
      stderr += d;
    });
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr });
    });
    if (opts.input !== undefined && child.stdin) {
      child.stdin.on("error", () => {});
      child.stdin.end(opts.input);
    }
  });
}

/** Runs a program and returns its trimmed output, throwing with its error output on failure. */
export async function must(cmd: string, args: string[], opts: RunOptions = {}): Promise<string> {
  const r = await run(cmd, args, opts);
  if (r.code !== 0) {
    const detail = r.stderr.trim() || r.stdout.trim() || `exit ${r.code}`;
    throw new Error(`${cmd} ${args[0] ?? ""}: ${detail}`);
  }
  return r.stdout.trim();
}

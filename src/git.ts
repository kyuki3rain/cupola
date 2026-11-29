import { execFile, spawn, spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

/** Subcommands that talk to a remote, which can hang on a stalled connection. */
const NETWORK = new Set(["fetch", "ls-remote", "push", "pull", "clone"]);
/**
 * How long a network call may take: a first try that is short, since a stalled
 * connection (an ssh session that never answers) is far more common than a
 * transfer this slow, and a longer second try.
 */
const NETWORK_TIMEOUTS_MS = [30_000, 90_000];

/**
 * How a network call is bounded. A diagnosis (`cupola doctor`) waits less and
 * does not retry: a remote that does not answer is reported, not waited out.
 */
export interface NetworkLimits {
  timeoutMs?: number;
  retry?: boolean;
}

export async function git(
  cwd: string,
  args: string[],
  limits: NetworkLimits = {},
): Promise<string> {
  if (!NETWORK.has(args[0] ?? "")) {
    const { stdout } = await exec("git", args, { cwd, maxBuffer: 256 * 1024 * 1024 });
    return stdout.trim();
  }
  if (args[0] === "push") {
    // Forgotten when the push starts and again when it ends, so that nothing
    // asked while it ran is kept; a failed push may have moved refs too.
    remoteCache.clear();
    try {
      return await network(cwd, args, limits);
    } finally {
      remoteCache.clear();
    }
  }
  const heads = headsQuery(args);
  if (heads) return answerHeads(cwd, heads, limits);
  const once = fetchOnce(args);
  if (once) {
    const key = `${await repoKey(cwd)}\0${args.join("\0")}`;
    const done = remoteCache.get(key);
    if (done) return done;
    const pending = network(cwd, args, limits);
    remoteCache.set(key, pending);
    pending.catch(() => remoteCache.delete(key));
    return pending;
  }
  return network(cwd, args, limits);
}

/** Runs a network call, bounded; a stalled try is stopped with everything it started. */
async function network(cwd: string, args: string[], limits: NetworkLimits): Promise<string> {
  const timeouts =
    limits.timeoutMs !== undefined ? [limits.timeoutMs, limits.timeoutMs] : NETWORK_TIMEOUTS_MS;
  const attempts = limits.retry === false ? 1 : 2;
  for (let attempt = 0; ; attempt++) {
    const timeout = timeouts[attempt] ?? NETWORK_TIMEOUTS_MS[1] ?? 90_000;
    const result = await runBounded(cwd, args, timeout);
    if (!result.stalled) return result.stdout;
    // A stalled connection is tried once more; a second stall is the caller's to handle.
    if (attempt + 1 >= attempts) {
      const waited = timeouts.slice(0, attempts).map((t) => `${t / 1000}s`);
      throw new Error(
        `git ${args[0]} did not answer within ${
          attempts > 1 && waited[0] === waited[1] ? `${waited[0]} twice` : waited.join(", then ")
        }; check the connection to origin and run again`,
      );
    }
  }
}

/**
 * Runs git bounded: a stalled try is stopped with everything it started (its
 * transport: ssh, a credential helper), since killing git alone leaves ssh
 * connected. git stays in the terminal's session, so ssh can still prompt and
 * Ctrl-C still reaches it.
 * Fails as `execFile` does, with `code` (the exit code) and `stderr`.
 */
function runBounded(
  cwd: string,
  args: string[],
  timeout: number,
): Promise<{ stalled: false; stdout: string } | { stalled: true }> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn("git", args, {
      cwd,
      env: noPrompts(),
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    let stdout = "";
    let stderr = "";
    let stalled = false;
    child.stdout?.on("data", (d) => {
      stdout += d;
    });
    child.stderr?.on("data", (d) => {
      stderr += d;
    });
    const timer = setTimeout(() => {
      stalled = true;
      killTree(child.pid);
    }, timeout);
    // Once stopped, git's exit is the answer: a process that escaped the kill
    // may still hold its output open, and is not waited for.
    child.on("exit", () => {
      if (!stalled) return;
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolvePromise({ stalled: true });
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (stalled) resolvePromise({ stalled: true });
      else if (code === 0) resolvePromise({ stalled: false, stdout: stdout.trim() });
      else
        reject(
          Object.assign(new Error(`git ${args[0]} failed: ${stderr.trim()}`), {
            code,
            stdout,
            stderr,
          }),
        );
    });
  });
}

/** Kills a process and its descendants, deepest first. */
function killTree(pid: number | undefined): void {
  if (pid === undefined) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(pid), "/t", "/f"], { windowsHide: true });
    return;
  }
  const signal = (p: number, s: NodeJS.Signals) => {
    try {
      process.kill(p, s);
    } catch {
      // already gone
    }
  };
  // Stop each process before listing its children, so that none starts a
  // child after the listing and is left running (holding git's output open).
  const stopped = new Set<number>();
  const order: number[] = [];
  let found = [pid];
  while (found.length > 0) {
    for (const p of found) {
      signal(p, "SIGSTOP");
      stopped.add(p);
      order.unshift(p);
    }
    const ps = spawnSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8" });
    found = [];
    for (const line of (ps.stdout ?? "").split("\n")) {
      const [child, parent] = line.trim().split(/\s+/).map(Number);
      if (child && parent !== undefined && stopped.has(parent) && !stopped.has(child))
        found.push(child);
    }
  }
  for (const p of order) signal(p, "SIGKILL");
}

/**
 * What one command already learned from each origin: the branches on it, and
 * the fetches into tracking refs it made. A command asks origin about each
 * repository once, not once per question (worktrees share their repository's).
 * A push forgets it all, since origin has changed.
 */
const remoteCache = new Map<string, Promise<string>>();

/** Starts a command afresh: what origin held for an earlier one may have changed since. */
export function forgetRemotes(): void {
  remoteCache.clear();
}

async function repoKey(cwd: string): Promise<string> {
  return resolve(cwd, await git(cwd, ["rev-parse", "--git-common-dir"]));
}

/** `ls-remote [--exit-code] --heads origin <refs/heads/…>`: answered from one listing of origin's branches. */
function headsQuery(args: string[]): { pattern: string; exitCode: boolean } | undefined {
  const rest = args.slice(1);
  const exitCode = rest[0] === "--exit-code";
  if (exitCode) rest.shift();
  if (rest.length !== 3 || rest[0] !== "--heads" || rest[1] !== "origin") return undefined;
  const pattern = rest[2] ?? "";
  if (!pattern.startsWith("refs/heads/") || /[?[\\]/.test(pattern)) return undefined;
  return { pattern, exitCode };
}

async function answerHeads(
  cwd: string,
  query: { pattern: string; exitCode: boolean },
  limits: NetworkLimits,
): Promise<string> {
  const key = `${await repoKey(cwd)}\0heads`;
  let listing = remoteCache.get(key);
  if (!listing) {
    listing = network(cwd, ["ls-remote", "--heads", "origin"], limits);
    remoteCache.set(key, listing);
    listing.catch(() => remoteCache.delete(key));
  }
  const all = await listing;
  const match = new RegExp(
    `^${query.pattern
      .split("*")
      .map((part) => part.replace(/[.+^${}()|]/g, "\\$&"))
      .join(".*")}$`,
  );
  const lines = all.split("\n").filter((line) => match.test(line.split("\t")[1] ?? ""));
  if (lines.length === 0 && query.exitCode) {
    throw Object.assign(new Error(`git ls-remote: ${query.pattern} is not on origin`), {
      code: 2,
      stderr: "",
    });
  }
  return lines.join("\n");
}

/**
 * A fetch into tracking refs (every refspec names its destination) is made once
 * per command. A fetch read through FETCH_HEAD is always made: the next fetch
 * would overwrite what it read.
 */
function fetchOnce(args: string[]): boolean {
  if (args[0] !== "fetch") return false;
  const refspecs = args.slice(1).filter((a) => !a.startsWith("-") && a !== "origin");
  return refspecs.length > 0 && refspecs.every((r) => r.includes(":"));
}

/**
 * A remote call never waits on git's own prompt for a user name or password:
 * it fails at once instead, and the caller reports it. An ssh prompt is left to
 * the user's ssh setup (`core.sshCommand`, an agent) and stopped by the timeout.
 */
function noPrompts(): NodeJS.ProcessEnv {
  return { ...process.env, GIT_TERMINAL_PROMPT: "0" };
}

/** Like `git`, but keeps the output exactly, leading and trailing blank lines included. */
export async function gitRaw(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await exec("git", args, { cwd, maxBuffer: 256 * 1024 * 1024 });
  return stdout;
}

export async function gitUserEmail(cwd: string): Promise<string> {
  try {
    return await git(cwd, ["config", "user.email"]);
  } catch {
    return "unknown";
  }
}

export async function head(cwd: string): Promise<string> {
  return git(cwd, ["rev-parse", "--short", "HEAD"]);
}

async function hasRemote(cwd: string, name: string): Promise<boolean> {
  return (await git(cwd, ["remote"])).split("\n").includes(name);
}

/**
 * The branch the work runs on. A run never writes on a detached HEAD or on the
 * default branch: the record must not reach `main`.
 */
export async function workBranch(cwd: string): Promise<string> {
  let branch: string;
  try {
    branch = await git(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  } catch {
    throw new Error("HEAD is detached; run in the work's worktree, on its branch");
  }
  const defaultBranch = await originDefaultBranch(cwd);
  if (
    branch === defaultBranch ||
    (defaultBranch === undefined && (branch === "main" || branch === "master"))
  ) {
    throw new Error(`${branch} is the default branch; run in the work's worktree, on its branch`);
  }
  return branch;
}

/** origin's default branch, or undefined when it cannot be told. */
export async function originDefaultBranch(
  cwd: string,
  limits: NetworkLimits = {},
): Promise<string | undefined> {
  try {
    return (await git(cwd, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"])).replace(
      /^origin\//,
      "",
    );
  } catch {
    // origin/HEAD is set by clone only; ask origin itself when it is missing.
    try {
      const head = await git(cwd, ["ls-remote", "--symref", "origin", "HEAD"], limits);
      return /^ref: refs\/heads\/(\S+)\s+HEAD/m.exec(head)?.[1];
    } catch {
      return undefined;
    }
  }
}

/**
 * Whether origin's copy of the branch holds commits this checkout does not
 * have. False when there is no origin or the branch is not on it yet.
 */
export async function behindOrigin(cwd: string, branch: string): Promise<boolean> {
  if (!(await hasRemote(cwd, "origin"))) return false;
  try {
    await git(cwd, ["ls-remote", "--exit-code", "--heads", "origin", `refs/heads/${branch}`]);
  } catch (error) {
    // Exit code 2: origin is reachable and the branch is not on it yet.
    if ((error as { code?: number }).code === 2) return false;
    throw new Error(`cannot reach origin to check ${branch}; try again when it is reachable`);
  }
  await git(cwd, ["fetch", "--quiet", "origin", `refs/heads/${branch}`]);
  try {
    await git(cwd, ["merge-base", "--is-ancestor", "FETCH_HEAD", "HEAD"]);
    return false;
  } catch {
    return true;
  }
}

/**
 * Commits the given paths only, and pushes the branch to origin under its own
 * name, so that anyone can pick the work up. A failed push is an
 * error: the commit stays local, and a later run pushes it once resolved.
 */
export async function commitPaths(
  cwd: string,
  branch: string,
  paths: string[],
  message: string,
): Promise<{ committed: boolean; pushed: boolean }> {
  await git(cwd, ["add", "--all", "--", ...paths]);
  const staged = await git(cwd, ["diff", "--cached", "--name-only", "--", ...paths]);
  if (staged !== "") {
    await git(cwd, ["commit", "--quiet", "--only", "-m", message, "--", ...paths]);
  }
  return { committed: staged !== "", pushed: await pushBranch(cwd, branch) };
}

/**
 * Pushes the branch to origin under its own name; false when there is no
 * origin. A failed push is an error: the commits stay local until resolved.
 */
export async function pushBranch(cwd: string, branch: string): Promise<boolean> {
  if (!(await hasRemote(cwd, "origin"))) return false;
  try {
    await git(cwd, ["push", "--quiet", "-u", "origin", `HEAD:refs/heads/${branch}`]);
  } catch (error) {
    const lines = ((error as { stderr?: string }).stderr ?? "").split("\n").map((l) => l.trim());
    const detail =
      lines.filter((l) => /^(!|error:|fatal:)/.test(l)).join("; ") ||
      lines.filter((l) => l !== "" && !l.startsWith("hint:")).at(-1) ||
      "unknown reason";
    throw new Error(
      `committed on ${branch} but could not push it (${detail}). Nobody else can see this progress ` +
        `until it is pushed: pull origin ${branch}, resolve, push, and run again`,
    );
  }
  return true;
}

/** Runs git with extra environment and standard input, for plumbing that needs them. */
export function gitWith(
  cwd: string,
  args: string[],
  opts: { env?: NodeJS.ProcessEnv; input?: string } = {},
): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn("git", args, {
      cwd,
      env: { ...process.env, ...opts.env },
      stdio: [opts.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (d) => {
      stdout += d;
    });
    child.stderr?.on("data", (d) => {
      stderr += d;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolvePromise(stdout.trim());
      else
        reject(
          Object.assign(new Error(`git ${args[0]} failed: ${stderr.trim()}`), { code, stderr }),
        );
    });
    if (opts.input !== undefined && child.stdin) {
      child.stdin.on("error", () => {}); // git may exit before reading all of it; its exit code says why
      child.stdin.end(opts.input);
    }
  });
}

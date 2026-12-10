import { execFile, spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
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
  const specs = fetchSpecs(args);
  if (specs) return fetchEach(cwd, args, specs, limits);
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

const repoKeys = new Map<string, Promise<string>>();

/** Where a checkout's repository lives never changes in a run, and the answer was asked for dozens of times. */
function repoKey(cwd: string): Promise<string> {
  let key = repoKeys.get(cwd);
  if (!key) {
    key = git(cwd, ["rev-parse", "--git-common-dir"]).then((dir) => resolve(cwd, dir));
    key.catch(() => repoKeys.delete(cwd));
    repoKeys.set(cwd, key);
  }
  return key;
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
 * The refspecs of a fetch into tracking refs (every refspec names its destination), which is
 * made once per command. A fetch read through FETCH_HEAD is always made: the next fetch would
 * overwrite what it read.
 */
function fetchSpecs(args: string[]): string[] | undefined {
  if (args[0] !== "fetch") return undefined;
  const refspecs = args.slice(1).filter((a) => !a.startsWith("-") && a !== "origin");
  return refspecs.length > 0 && refspecs.every((r) => r.includes(":")) ? refspecs : undefined;
}

/**
 * Fetches each refspec once per command: those not yet asked for go to origin in one call (one
 * round trip however many branches), the others wait for the call that has them.
 */
async function fetchEach(
  cwd: string,
  args: string[],
  specs: string[],
  limits: NetworkLimits,
): Promise<string> {
  const repo = await repoKey(cwd);
  const key = (spec: string) => `${repo}\0fetch\0${spec}`;
  const fresh = specs.filter((spec) => !remoteCache.has(key(spec)));
  if (fresh.length > 0) {
    const flags = args.slice(1).filter((a) => a.startsWith("-"));
    const pending = network(cwd, ["fetch", ...flags, "origin", ...fresh], limits);
    for (const spec of fresh) {
      remoteCache.set(key(spec), pending);
      pending.catch(() => remoteCache.delete(key(spec)));
    }
  }
  const answers = await Promise.all(specs.map((spec) => remoteCache.get(key(spec))));
  return answers[0] ?? "";
}

/**
 * Fetches branches of origin into tracking refs (`refs/remotes/origin/<name>`) together: the ones
 * origin has are fetched in one call, and returned. Asking origin which exist is shared with every
 * other such question of the command.
 */
export async function fetchBranches(
  cwd: string,
  names: string[],
  limits: NetworkLimits = {},
): Promise<Set<string>> {
  const there = new Set<string>();
  await Promise.all(
    [...new Set(names)].map(async (name) => {
      try {
        if (await git(cwd, ["ls-remote", "--heads", "origin", `refs/heads/${name}`], limits))
          there.add(name);
      } catch {
        // cannot tell: the fetch below tries it alone
        there.add(name);
      }
    }),
  );
  const wanted = [...there];
  if (wanted.length === 0) return there;
  const spec = (name: string) => `+refs/heads/${name}:refs/remotes/origin/${name}`;
  try {
    await git(cwd, ["fetch", "--quiet", "origin", ...wanted.map(spec)], limits);
    return there;
  } catch {
    // one that vanished (or a failure) is told apart by asking for each alone
    const got = new Set<string>();
    for (const name of wanted) {
      try {
        await git(cwd, ["fetch", "--quiet", "origin", spec(name)], limits);
        got.add(name);
      } catch {
        // not there
      }
    }
    return got;
  }
}

/**
 * A remote call never waits on git's own prompt for a user name or password:
 * it fails at once instead, and the caller reports it. An ssh prompt is left to
 * the user's ssh setup (`core.sshCommand`, an agent) and stopped by the timeout.
 */
function noPrompts(): NodeJS.ProcessEnv {
  return { ...process.env, GIT_TERMINAL_PROMPT: "0", ...sharedSsh() };
}

let sshShare: { GIT_SSH_COMMAND?: string } | undefined;

/**
 * Each git call to an ssh remote opens its own connection, and the handshake is most of the
 * time a call takes (about 2 s of 2.5). Ssh calls of one run share one connection kept for a
 * short while, but only when asked for with `CUPOLA_SSH_SHARING=1`: the ssh that stays behind keeps
 * the pipes git's output comes through open, so a command can wait for them to close (up to the 120 s
 * it stays) with no output, on some systems (OpenSSH 10.5, no terminal). A user's own ssh command
 * (`GIT_SSH`, `GIT_SSH_COMMAND`, `core.sshCommand`) is left alone. Windows' ssh has no sharing.
 */
function sharedSsh(): { GIT_SSH_COMMAND?: string } {
  if (sshShare) return sshShare;
  sshShare = {};
  if (process.platform === "win32" || process.env.CUPOLA_SSH_SHARING !== "1") return sshShare;
  if (process.env.GIT_SSH || process.env.GIT_SSH_COMMAND) return sshShare;
  const own = spawnSync("git", ["config", "--get", "core.sshCommand"], { encoding: "utf8" });
  if (own.status === 0 && own.stdout.trim()) return sshShare;
  try {
    // Under the user's own home, never in a shared directory: whoever can make the socket
    // can speak for this connection. (A short path: a socket's path is limited to about 100.)
    const dir = join(homedir(), ".cache", "cupola", "ssh");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    sshShare = {
      GIT_SSH_COMMAND: `ssh -o ControlMaster=auto -o ControlPath=${dir}/%C -o ControlPersist=120`,
    };
  } catch {
    // No place for the socket: connect as before.
  }
  return sshShare;
}

/** Like `git`, but keeps the output exactly, leading and trailing blank lines included. */
export async function gitRaw(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await exec("git", args, { cwd, maxBuffer: 256 * 1024 * 1024 });
  return stdout;
}

export async function head(cwd: string): Promise<string> {
  return git(cwd, ["rev-parse", "--short", "HEAD"]);
}

async function hasRemote(cwd: string, name: string): Promise<boolean> {
  return (await git(cwd, ["remote"])).split("\n").includes(name);
}

const defaultBranches = new Map<string, Promise<string | undefined>>();

/** origin's default branch, or undefined when it cannot be told. */
export function originDefaultBranch(
  cwd: string,
  limits: NetworkLimits = {},
): Promise<string | undefined> {
  // Asked once per work and per spec, and the answer does not change within a run.
  let known = defaultBranches.get(cwd);
  if (!known) {
    known = askDefaultBranch(cwd, limits);
    defaultBranches.set(cwd, known);
  }
  return known;
}

async function askDefaultBranch(cwd: string, limits: NetworkLimits): Promise<string | undefined> {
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

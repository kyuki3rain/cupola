import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git, gitWith } from "./git.js";

/**
 * Files kept on a branch of origin that nothing checks out: Cupola's records
 * (the files tracker's cases, a git host's changes). Writes go through a
 * temporary index straight to a commit, so no checkout is touched, and are
 * pushed at once so that everyone sees them.
 */
export interface BranchStore {
  /** origin's tip of the branch, fetched; undefined while nothing was ever written. */
  tip(): Promise<string | undefined>;
  /** A file at a commit; undefined when it is not there. */
  read(commit: string, path: string): Promise<string | undefined>;
  /** Many files at commits in one call (`undefined` for each that is not there). Optional: `read` one by one without it. */
  readMany?(items: { commit: string; path: string }[]): Promise<(string | undefined)[]>;
  /** The files directly under a directory at a commit. */
  list(commit: string, dir: string): Promise<string[]>;
  /**
   * Commits one file on top of the tip and pushes it, retried when someone
   * pushed first. `change` is given the tip (undefined before the first
   * write) and whether this is a retry, and gives the path and new text, or
   * undefined when there is nothing to write — after a retry, a push that
   * failed to report may have landed.
   */
  write(
    change: (
      parent: string | undefined,
      retried: boolean,
    ) => Promise<{ path: string; text: string } | undefined>,
    message: string,
    retry?: RetryPolicy,
  ): Promise<string | undefined>;
  /**
   * The commits of the branch's first-parent history, oldest first, with the
   * files each added or changed. Given `since`, only the commits after it.
   * Nothing is fetched: call `tip` first.
   */
  history(since?: string): Promise<{ commit: string; files: string[] }[]>;
}

/** How a write that lost a race tries again. */
export interface RetryPolicy {
  /** How many pushes are tried in all. */
  attempts: number;
  /** How long to wait after the n-th lost race (from 0), in milliseconds. */
  delayMs?: (attempt: number) => number;
  /** Waits, injectable for tests. */
  sleep?: (ms: number) => Promise<void>;
}

/** The first store's own limit, kept for what writes through it today. */
const THREE_TRIES: RetryPolicy = { attempts: 3 };

export function branchStore(root: string, branch: string, trackingRef: string): BranchStore {
  /**
   * What this store pushed last: the next write goes on top of it without asking origin first (a
   * command that appends several events in a row saves a round trip each). If someone pushed in
   * between, the push is refused as a lost race and the write goes on top of origin's tip.
   */
  let pushed: string | undefined;
  /**
   * Two fetches into the same tracking ref at once make git refuse one of them ("cannot lock ref
   * ... but expected"): the fetches of a store go one after the other, and one that still meets
   * another process's fetch is made again.
   */
  let fetching: Promise<unknown> = Promise.resolve();
  function tip(): Promise<string | undefined> {
    const mine = fetching.then(
      () => fetchTip(),
      () => fetchTip(),
    );
    fetching = mine.catch(() => undefined);
    return mine;
  }
  async function fetchTip(): Promise<string | undefined> {
    // Fetching is the one round trip a present branch needs; only a failure asks whether the
    // branch is absent (a new project) or origin cannot be reached.
    try {
      for (let again = 0; ; again++) {
        try {
          await git(root, ["fetch", "--quiet", "origin", `+refs/heads/${branch}:${trackingRef}`]);
          break;
        } catch (error) {
          const stderr = (error as { stderr?: string }).stderr ?? "";
          if (again >= 4 || !/cannot lock ref/.test(stderr)) throw error;
          await new Promise((r) => setTimeout(r, 50 * (again + 1)));
        }
      }
    } catch (fetchError) {
      try {
        await git(root, ["ls-remote", "--exit-code", "--heads", "origin", `refs/heads/${branch}`]);
      } catch (error) {
        if ((error as { code?: number }).code === 2) return undefined;
        throw new Error(`cannot reach origin to read ${branch}; try again when it is reachable`);
      }
      // The branch is there and the fetch still failed: that is the fetch's own error.
      throw fetchError;
    }
    return git(root, ["rev-parse", trackingRef]);
  }

  return {
    tip,
    async read(commit, path) {
      try {
        return await git(root, ["show", `${commit}:${path}`]);
      } catch {
        return undefined;
      }
    },
    async readMany(items) {
      if (items.length === 0) return [];
      const out = await new Promise<Buffer>((done, fail) => {
        const child = spawn("git", ["cat-file", "--batch"], { cwd: root });
        const chunks: Buffer[] = [];
        child.stdout.on("data", (d: Buffer) => chunks.push(d));
        child.on("error", fail);
        child.on("close", (code) =>
          code === 0 ? done(Buffer.concat(chunks)) : fail(new Error(`git cat-file exited ${code}`)),
        );
        child.stdin.end(`${items.map((i) => `${i.commit}:${i.path}`).join("\n")}\n`);
      });
      const texts: (string | undefined)[] = [];
      let at = 0;
      for (let i = 0; i < items.length; i++) {
        const end = out.indexOf(10, at);
        const header = out.toString("utf8", at, end);
        at = end + 1;
        const size = /^\S+ blob (\d+)$/.exec(header)?.[1];
        if (size === undefined) {
          texts.push(undefined);
          continue;
        }
        texts.push(out.toString("utf8", at, at + Number(size)).trim());
        at += Number(size) + 1;
      }
      return texts;
    },
    async list(commit, dir) {
      return (await git(root, ["ls-tree", "--name-only", commit, `${dir}/`]))
        .split("\n")
        .filter((p) => p !== "");
    },
    async history(since) {
      const range = since ? [`${since}..${trackingRef}`] : [trackingRef];
      const out = await git(root, [
        "log",
        "--first-parent",
        "--reverse",
        "--name-only",
        "--format=%x01%H",
        ...range,
      ]);
      return out
        .split("\x01")
        .filter((chunk) => chunk.trim() !== "")
        .map((chunk) => {
          const [commit = "", ...files] = chunk.split("\n").filter((l) => l.trim() !== "");
          return { commit: commit.trim(), files: files.map((f) => f.trim()) };
        });
    },
    async write(change, message, retry = THREE_TRIES) {
      for (let attempt = 0; ; attempt++) {
        const parent = attempt === 0 && pushed !== undefined ? pushed : await tip();
        const file = await change(parent, attempt > 0);
        if (file === undefined) return undefined;
        const dir = await mkdtemp(join(tmpdir(), "cupola-store-"));
        try {
          const env = { GIT_INDEX_FILE: join(dir, "index") };
          await gitWith(root, parent ? ["read-tree", parent] : ["read-tree", "--empty"], { env });
          const blob = await gitWith(root, ["hash-object", "-w", "--stdin"], { input: file.text });
          await gitWith(
            root,
            ["update-index", "--add", "--cacheinfo", `100644,${blob},${file.path}`],
            { env },
          );
          const tree = await gitWith(root, ["write-tree"], { env });
          const commit = await gitWith(
            root,
            ["commit-tree", tree, ...(parent ? ["-p", parent] : []), "-m", message],
            { env },
          );
          try {
            await git(root, ["push", "--quiet", "origin", `${commit}:refs/heads/${branch}`]);
            pushed = commit;
            return commit;
          } catch (error) {
            pushed = undefined;
            const stderr = (error as { stderr?: string }).stderr ?? "";
            // Only a race is retried: someone else's write landed first (or created the branch first).
            // Anything else is reported.
            const raced =
              /non-fast-forward|fetch first|\(stale info\)|reference already exists|but expected/.test(
                stderr,
              );
            if (!raced || attempt + 1 >= retry.attempts)
              throw new Error(`could not push ${branch} to origin (${pushProblem(stderr)})`);
            // A little waiting, so that many writers do not keep colliding in step.
            const wait = retry.delayMs?.(attempt) ?? 0;
            if (wait > 0)
              await (retry.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))))(wait);
          }
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      }
    },
  };
}

/** The lines of a failed push's stderr that say why. */
export function pushProblem(stderr: string): string {
  return (
    stderr
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => /^(!|error:|fatal:|remote:)/.test(l) && !/^remote:\s*$/.test(l))
      .join("; ") || "unknown reason"
  );
}

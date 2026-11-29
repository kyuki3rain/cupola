import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseFrontMatter } from "../frontmatter.js";
import { git, gitWith } from "../git.js";
import {
  appendLog,
  type CaseDoc,
  CaseError,
  type CaseSummary,
  closeCase,
  parseCase,
  type Tracker,
} from "./tracker.js";

/** The hub's branch that holds cases, committed and pushed to directly. */
export const WORK_BRANCH = "cupola/work";
const DIR = ".cupola/work";
const TIP = "refs/cupola/work-tip";

/**
 * The `files` tracker: cases as Markdown under `.cupola/work/` on the hub's
 * `cupola/work` branch. Writes go through a temporary index straight to a
 * commit, so no checkout is touched, and are pushed at once so that a filed
 * case is visible to everyone.
 */
export function filesTracker(root: string): Tracker {
  /** origin's tip of the branch, fetched; undefined while no case was ever filed. */
  async function tip(): Promise<string | undefined> {
    try {
      await git(root, [
        "ls-remote",
        "--exit-code",
        "--heads",
        "origin",
        `refs/heads/${WORK_BRANCH}`,
      ]);
    } catch (error) {
      if ((error as { code?: number }).code === 2) return undefined;
      throw new Error(`cannot reach origin to read ${WORK_BRANCH}; try again when it is reachable`);
    }
    await git(root, ["fetch", "--quiet", "origin", `+refs/heads/${WORK_BRANCH}:${TIP}`]);
    return git(root, ["rev-parse", TIP]);
  }

  async function read(commit: string, id: string): Promise<string | undefined> {
    try {
      return await git(root, ["show", `${commit}:${DIR}/${id}.md`]);
    } catch {
      return undefined;
    }
  }

  const summary = (id: string, text: string): CaseSummary => {
    const { data } = parseFrontMatter(text);
    return {
      id,
      title: typeof data.title === "string" ? data.title : "",
      url: `${WORK_BRANCH}:${DIR}/${id}.md`,
      open: !data.closed,
    };
  };

  /**
   * Commits the case `id` on top of the tip and pushes it, retried when
   * someone pushed first. `change` gives the new text, or undefined when it is
   * already there — after a retry, a push that failed to report may have landed.
   */
  async function write(
    id: string,
    change: (old: string | undefined, retried: boolean) => string | undefined,
    message: string,
  ) {
    for (let attempt = 0; ; attempt++) {
      const parent = await tip();
      const text = change(parent ? await read(parent, id) : undefined, attempt > 0);
      if (text === undefined) return;
      const dir = await mkdtemp(join(tmpdir(), "cupola-work-"));
      try {
        const env = { GIT_INDEX_FILE: join(dir, "index") };
        await gitWith(root, parent ? ["read-tree", parent] : ["read-tree", "--empty"], { env });
        const blob = await gitWith(root, ["hash-object", "-w", "--stdin"], { input: text });
        await gitWith(
          root,
          ["update-index", "--add", "--cacheinfo", `100644,${blob},${DIR}/${id}.md`],
          { env },
        );
        const tree = await gitWith(root, ["write-tree"], { env });
        const commit = await gitWith(
          root,
          ["commit-tree", tree, ...(parent ? ["-p", parent] : []), "-m", message],
          { env },
        );
        try {
          await git(root, ["push", "--quiet", "origin", `${commit}:refs/heads/${WORK_BRANCH}`]);
          return;
        } catch (error) {
          const stderr = (error as { stderr?: string }).stderr ?? "";
          // Only a race is retried: someone else's case landed first. Anything else is reported.
          const raced = /non-fast-forward|fetch first|\(stale info\)/.test(stderr);
          if (!raced || attempt >= 2) {
            const detail =
              stderr
                .split("\n")
                .map((l) => l.trim())
                .filter((l) => /^(!|error:|fatal:|remote:)/.test(l) && !/^remote:\s*$/.test(l))
                .join("; ") || "unknown reason";
            throw new Error(`could not push ${WORK_BRANCH} to origin (${detail})`);
          }
        }
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
  }

  return {
    async list() {
      const at = await tip();
      if (!at) return [];
      const names = (await git(root, ["ls-tree", "--name-only", at, `${DIR}/`]))
        .split("\n")
        .filter((p) => p.endsWith(".md"));
      const cases: CaseSummary[] = [];
      for (const path of names) {
        const id = path.slice(DIR.length + 1, -".md".length);
        const text = await read(at, id);
        if (text !== undefined) cases.push(summary(id, text));
      }
      return cases;
    },
    async show(id) {
      const at = await tip();
      const text = at ? await read(at, id) : undefined;
      if (text === undefined) return undefined;
      return { ...summary(id, text), text: `${text}\n` } satisfies CaseDoc;
    },
    async file(text) {
      const { id, title } = parseCase(text);
      await write(
        id,
        (old, retried) => {
          if (old === undefined) return text;
          if (retried && old.trim() === text.trim()) return undefined;
          throw new CaseError(`case ${id} is already filed`);
        },
        `case: file ${id}`,
      );
      return { id, title, url: `${WORK_BRANCH}:${DIR}/${id}.md`, open: true };
    },
    async close(id, line, day) {
      let closed = false;
      await write(
        id,
        (old) => {
          if (old === undefined) throw new CaseError(`no case ${id}`);
          // Closed already: by an earlier run, or by someone else while this one raced.
          if (parseFrontMatter(old).data.closed) {
            closed = false;
            return undefined;
          }
          closed = true;
          return appendLog(closeCase(old, day), line);
        },
        `case: close ${id}`,
      );
      return closed;
    },
    async log(id, line) {
      await write(
        id,
        (old, retried) => {
          if (old === undefined) throw new CaseError(`no case ${id}`);
          if (retried && old.trimEnd().endsWith(`- ${line}`)) return undefined;
          return appendLog(old, line);
        },
        `case: log ${id}`,
      );
    },
  };
}

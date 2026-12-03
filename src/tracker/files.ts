import { branchStore } from "../branch-store.js";
import { parseFrontMatter } from "../frontmatter.js";
import { git } from "../git.js";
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
  const store = branchStore(root, WORK_BRANCH, TIP);
  const tip = () => store.tip();
  const read = (commit: string, id: string) => store.read(commit, `${DIR}/${id}.md`);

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
    await store.write(async (parent, retried) => {
      const text = change(parent ? await read(parent, id) : undefined, retried);
      return text === undefined ? undefined : { path: `${DIR}/${id}.md`, text };
    }, message);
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

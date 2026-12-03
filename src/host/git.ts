import { branchStore, pushProblem } from "../branch-store.js";
import { git } from "../git.js";
import type { Change, CodeHost } from "./host.js";

/** The branch of each repository on a git host that holds its changes. */
export const CHANGES_BRANCH = "cupola/changes";
const DIR = "changes";
const TIP = "refs/cupola/changes-tip";
/** The trailer of the commit a change is merged as, which tells it merged whatever happens to the branch. */
const TRAILER = "Cupola-Change";

/** A change as the git host keeps it, one file per change on `cupola/changes`. */
interface Record {
  number: number;
  branch: string;
  base: string;
  title: string;
  body: string;
  draft: boolean;
  state: "open" | "closed" | "merged";
  /** Where the branch left the base when the change was opened: a branch still there has nothing to merge. */
  fork: string;
  /** The commit the change was merged as. */
  merged?: string;
  /** Why it was closed without merging. */
  closed?: string;
}

/**
 * A code host that is nothing but the repository's origin, on any git
 * server. A change is a record on the `cupola/changes` branch: the branch it
 * merges, into which base, its title, description, and whether it is a draft
 * or closed. It is merged by `cupola change merge` as one squashed commit on
 * the base, or by any merge that brings the branch into the base. It has no
 * reviewers, no feedback, no reactions (people react in a session), and no CI.
 */
export function gitHost(root: string, slug: string): CodeHost {
  const store = branchStore(root, CHANGES_BRANCH, TIP);
  const path = (n: number) => `${DIR}/${n}.json`;

  async function records(at: string | undefined): Promise<Record[]> {
    if (!at) return [];
    const out: Record[] = [];
    for (const file of await store.list(at, DIR)) {
      if (!file.endsWith(".json")) continue;
      const text = await store.read(at, file);
      if (text !== undefined) out.push(JSON.parse(text) as Record);
    }
    return out.sort((a, b) => a.number - b.number);
  }

  async function recordOf(number: number): Promise<Record> {
    const at = await store.tip();
    const text = at ? await store.read(at, path(number)) : undefined;
    if (text === undefined) throw new Error(`no change #${number} in ${slug}`);
    return JSON.parse(text) as Record;
  }

  /** Rewrites a change's record with `edit`, which says what it becomes (undefined: as it is). */
  async function update(number: number, edit: (r: Record) => Record | undefined, message: string) {
    await store.write(async (parent) => {
      const text = parent ? await store.read(parent, path(number)) : undefined;
      if (text === undefined) throw new Error(`no change #${number} in ${slug}`);
      const next = edit(JSON.parse(text) as Record);
      return next === undefined ? undefined : { path: path(number), text: json(next) };
    }, message);
  }

  /** origin's tip of a branch, fetched to its remote-tracking ref; undefined when origin has no such branch. */
  async function fetched(branch: string): Promise<string | undefined> {
    try {
      await git(root, ["ls-remote", "--exit-code", "--heads", "origin", `refs/heads/${branch}`]);
    } catch (error) {
      if ((error as { code?: number }).code === 2) return undefined;
      throw new Error(`cannot reach origin of ${slug}; try again when it is reachable`);
    }
    await git(root, [
      "fetch",
      "--quiet",
      "origin",
      `+refs/heads/${branch}:refs/remotes/origin/${branch}`,
    ]);
    return git(root, ["rev-parse", `refs/remotes/origin/${branch}`]);
  }

  async function ancestor(a: string, b: string): Promise<boolean> {
    try {
      await git(root, ["merge-base", "--is-ancestor", a, b]);
      return true;
    } catch {
      return false;
    }
  }

  /** The record as a change, its state derived: merged once the base holds it, however it got there. */
  async function changeOf(r: Record): Promise<Change> {
    const url = `${slug}#${r.number}`;
    const head = await fetched(r.branch);
    const base = r.state === "open" ? await fetched(r.base) : undefined;
    let state = r.state;
    if (state === "open" && base) {
      const squashed = await git(root, [
        "log",
        "--format=%H",
        "-1",
        "-E",
        `--grep=^${TRAILER}: ${escapeRegex(url)}$`,
        base,
      ]);
      if (squashed !== "" || (head && head !== r.fork && (await ancestor(head, base))))
        state = "merged";
    }
    return {
      number: r.number,
      url,
      title: r.title,
      state,
      draft: state === "open" && r.draft,
      ...(head ? { head } : {}),
    };
  }

  return {
    async findChange(branch) {
      const mine = (await records(await store.tip())).filter((r) => r.branch === branch);
      const latest = mine.at(-1);
      return latest ? changeOf(latest) : undefined;
    },
    async openChange({ branch, base, title, body, draft }) {
      const head = await fetched(branch);
      if (!head) throw new Error(`${branch} is not on origin of ${slug}: push it first`);
      const onto = await fetched(base);
      if (!onto) throw new Error(`${base} is not on origin of ${slug}`);
      const fork = await git(root, ["merge-base", onto, head]);
      let opened: Record | undefined;
      await store.write(async (parent, retried) => {
        const all = await records(parent);
        // A retry after a push that failed to report may find the change opened already.
        const there = all.find((r) => r.branch === branch && r.state === "open");
        if (retried && there) {
          opened = there;
          return undefined;
        }
        const number = (all.at(-1)?.number ?? 0) + 1;
        opened = { number, branch, base, title, body, draft, state: "open", fork };
        return { path: path(number), text: json(opened) };
      }, `change: open ${branch}`);
      if (!opened) throw new Error(`could not open a change for ${branch} in ${slug}`);
      return changeOf(opened);
    },
    async body(number) {
      return (await recordOf(number)).body;
    },
    async reach(_change, work, opts) {
      // No page to open and nothing to react on: the CLI prints and merges the change.
      const of = `${work}${opts?.release ? " --release" : ""}`;
      return {
        read: `\`cupola change show ${of}\``,
        merge: `merge it with \`cupola change merge ${of}\``,
        reactions: false,
      };
    },
    async setBody(number, body) {
      await update(
        number,
        (r) => (r.body === body ? undefined : { ...r, body }),
        `change: describe #${number}`,
      );
    },
    async markReady(number) {
      await update(
        number,
        (r) => (r.draft ? { ...r, draft: false } : undefined),
        `change: ready #${number}`,
      );
    },
    async markDraft(number) {
      await update(
        number,
        (r) => (r.draft ? undefined : { ...r, draft: true }),
        `change: draft #${number}`,
      );
    },
    async closeChange(number, comment) {
      await update(
        number,
        (r) => (r.state === "closed" ? undefined : { ...r, state: "closed", closed: comment }),
        `change: close #${number}`,
      );
    },
    async requestReview() {
      throw new Error(
        `${slug} is on a git host, which has no reviewers to ask: set review.reviewer to subagent`,
      );
    },
    async feedback() {
      return { feedback: [], answers: [] };
    },
    async answer(_number, id) {
      throw new Error(`no feedback ${id} on a git host`);
    },
    async reactions() {
      return [];
    },
    async reply(_number, id) {
      throw new Error(`no reaction ${id} on a git host: people react in a session`);
    },
    async hasCi() {
      return false;
    },
    async checks() {
      return [];
    },
    async merge(number) {
      const r = await recordOf(number);
      const now = await changeOf(r);
      if (now.state === "merged") return;
      if (now.state !== "open") throw new Error(`${now.url} is closed`);
      if (r.draft) throw new Error(`${now.url} is a draft: it is not at its gate yet`);
      const head = now.head;
      if (!head) throw new Error(`${r.branch} is not on origin of ${slug}`);
      const base = await fetched(r.base);
      if (!base) throw new Error(`${r.base} is not on origin of ${slug}`);
      let tree: string;
      try {
        tree =
          (await git(root, ["merge-tree", "--write-tree", "--no-messages", base, head]))
            .split("\n")[0]
            ?.trim() ?? "";
      } catch {
        throw new Error(
          `${r.branch} conflicts with ${r.base} in ${slug}: bring ${r.base} into ${r.branch} first`,
        );
      }
      const message = `${r.title}\n\n${r.body.trim()}\n\n${TRAILER}: ${now.url}\n`;
      const commit = await git(root, ["commit-tree", tree, "-p", base, "-m", message]);
      try {
        await git(root, ["push", "--quiet", "origin", `${commit}:refs/heads/${r.base}`]);
      } catch (error) {
        const stderr = (error as { stderr?: string }).stderr ?? "";
        throw new Error(
          `could not push ${r.base} of ${slug} (${pushProblem(stderr)}); if it moved on, merge again`,
        );
      }
      // The trailer already tells it merged; the record says so too, and with which commit.
      await update(
        number,
        (x) => (x.state === "merged" ? undefined : { ...x, state: "merged", merged: commit }),
        `change: merged #${number}`,
      );
    },
  };
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function json(r: Record): string {
  return `${JSON.stringify(r, null, 2)}\n`;
}

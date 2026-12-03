import { existsSync } from "node:fs";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { epicPath, pathsAt } from "../config.js";
import { git, originDefaultBranch } from "../git.js";
import { codeHost } from "../host/index.js";
import type { Io } from "../io.js";
import type { Card } from "../record.js";
import { writeInside } from "../safe-write.js";
import { type CupolaBlock, epicFront, type Revision, readBlock, revisionsOf } from "../spec.js";
import { gitTree, type Tree } from "../tree.js";
import { assertWorkId, workBranchName } from "../work.js";
import type { Workspace } from "../workspace.js";
import { recordsAbort } from "./epic.js";
import { fetchOrKeep, workTree } from "./status.js";
import { trackerOf } from "./work.js";

/**
 * Revisions of a running epic: the agreed epic on origin's
 * default branch, and the draft of a revision whose `epic` change is open.
 */

/** The agreed epic's text, from origin's default branch. */
export async function agreedEpicText(root: string, epic: string): Promise<string | undefined> {
  const base = await originDefaultBranch(root);
  if (!base) return undefined;
  const ref = `refs/remotes/origin/${base}`;
  try {
    await fetchOrKeep(root, `refs/heads/${base}`, ref);
  } catch {
    return undefined;
  }
  return gitTree(root, ref).read(epicPath(await pathsAt(root), epic));
}

/** The draft of a revision under agreement (its `epic` change is open), or undefined. */
async function draftEpicText(io: Io, root: string, epic: string): Promise<string | undefined> {
  const change = await (io.host ?? codeHost)(root).findChange(workBranchName(epic));
  if (change?.state !== "open") return undefined;
  return (await workTree(root, workBranchName(epic))).tree.read(
    epicPath(await pathsAt(root), epic),
  );
}

function revisions(path: string, text: string | undefined): Revision[] {
  return text === undefined ? [] : revisionsOf(epicFront(path, text).epic);
}

/**
 * The plan a revision under agreement has for a component other than
 * `continue`: the spec waits until it is agreed.
 */
export async function pendingPlan(
  io: Io,
  root: string,
  epic: string,
  component: string,
): Promise<{ revision: number; plan: string } | undefined> {
  const path = epicPath(await pathsAt(root), epic);
  const draft = revisions(path, await draftEpicText(io, root, epic));
  if (draft.length === 0) return undefined;
  const agreed = Math.max(1, ...revisions(path, await agreedEpicText(root, epic)).map((r) => r.n));
  for (const r of draft.filter((r) => r.n > agreed)) {
    const plan = r.plans.get(component);
    if (plan && plan !== "continue") return { revision: r.n, plan };
  }
  return undefined;
}

/** The agreed revisions a spec has not taken in yet, with its component's plan in each. */
export async function revisionsToApply(
  root: string,
  block: CupolaBlock,
): Promise<{ revision: number; plan: string }[]> {
  const path = epicPath(await pathsAt(root), block.epic);
  return revisions(path, await agreedEpicText(root, block.epic))
    .filter((r) => r.n > (block.revision ?? 1))
    .map((r) => ({ revision: r.n, plan: r.plans.get(block.component) ?? "continue" }));
}

/**
 * Cards whose `revise-epic` answer a revision has carried out (its `from:
 * card <spec>#<n>`, agreed or under agreement): they no longer end the run.
 */
export async function carriedOut(
  io: Io,
  root: string,
  spec: string,
  epic: string,
  cards: Card[],
): Promise<Card[]> {
  if (!cards.some((c) => c.effect === "revise-epic")) return cards;
  const path = epicPath(await pathsAt(root), epic);
  const from = new Set(
    [
      ...revisions(path, await agreedEpicText(root, epic)),
      ...revisions(path, await draftEpicText(io, root, epic)),
    ].flatMap((r) => (r.from ? [r.from] : [])),
  );
  return cards.map((c) =>
    c.effect === "revise-epic" && from.has(`${spec}#${c.card}`) ? { ...c, effect: "continue" } : c,
  );
}

/**
 * Why a spec of a running epic no longer runs, if it does not: an agreed
 * revision drops its component, or the epic was aborted (recorded on its
 * cases).
 */
export async function droppedBecause(
  io: Io,
  root: string,
  epic: string,
  component: string,
): Promise<string | undefined> {
  const path = epicPath(await pathsAt(root), epic);
  const agreed = await agreedEpicText(root, epic);
  if (agreed === undefined) return undefined;
  const drop = revisionsOf(epicFront(path, agreed).epic).find(
    (r) => r.plans.get(component) === "drop",
  );
  if (drop) return `R${drop.n} of ${epic} drops it`;
  const tracker = await trackerOf(io);
  for (const c of epicFront(path, agreed).front.cases) {
    const shown = await tracker.show(c);
    if (shown && recordsAbort(shown.text, epic)) return `epic ${epic} is aborted`;
  }
  return undefined;
}

/** The first agreed revision a spec has not taken in that redesigns it, if any. */
export async function redesignToTakeIn(
  root: string,
  tree: Tree,
  spec: string,
): Promise<number | undefined> {
  const file = `.kiro/specs/${spec}/spec.json`;
  const raw = await tree.read(file);
  const block = raw === undefined ? undefined : readBlock(file, raw);
  if (!block) return undefined;
  return (await revisionsToApply(root, block)).find((t) => t.plan === "redesign")?.revision;
}

/**
 * In a component's repository, which has no epics of its own, the
 * agreed epic a spec runs against is copied from the hub into the worktree at
 * the same path as in the hub, kept out of git by the repository's exclude file, so that
 * the spec and its phases read it where the hub's specs do. Returns whether a
 * copy was written; in the hub, the epic is on the branch itself.
 */
export async function snapshotEpic(ws: Workspace, root: string, epic: string): Promise<boolean> {
  assertWorkId(epic);
  if (ws.here.isHub) return false;
  const text = await agreedEpicText(ws.hub.main, epic);
  if (text === undefined) {
    throw new Error(
      `${epicPath(ws.config.paths, epic)} is not on the hub's default branch: is the epic agreed?`,
    );
  }
  const dir = ws.config.paths.epics;
  const exclude = await git(root, [
    "rev-parse",
    "--path-format=absolute",
    "--git-path",
    "info/exclude",
  ]);
  const have = existsSync(exclude) ? await readFile(exclude, "utf8") : "";
  if (!have.split("\n").includes(`/${dir}/`)) {
    await mkdir(dirname(exclude), { recursive: true });
    await appendFile(exclude, `${have === "" || have.endsWith("\n") ? "" : "\n"}/${dir}/\n`);
  }
  await writeInside(root, epicPath(ws.config.paths, epic), text);
  return true;
}

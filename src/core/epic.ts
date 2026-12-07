import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig, pathsAt, resolveComponents } from "../config.js";
import { commitPaths } from "../git.js";
import { appendEvent, type Ctx } from "./ctx.js";
import { assertSupported, parseEpicDoc } from "./epic-doc.js";
import { openGate } from "./gates.js";
import { epicBranch, epicDocPath, epicWorktreeName } from "./names.js";
import { loadState } from "./state.js";
import { ensureWorktree, worktreePath } from "./trees.js";

/** The epic template this stage serves, from the package (reconciled with the method's templates later). */
export function epicTemplate(): string {
  return readFileSync(
    fileURLToPath(new URL("../../templates/core/epic.md", import.meta.url)),
    "utf8",
  );
}

/** The components the project's configuration names; undefined when it has none to check against. */
async function configuredComponents(root: string): Promise<string[] | undefined> {
  try {
    return resolveComponents(await loadConfig(root)).map((c) => c.name);
  } catch {
    return undefined;
  }
}

/** Writes the epic's document into its worktree, commits it, and pushes the branch. */
async function commitDoc(ctx: Ctx, id: string, text: string, message: string): Promise<void> {
  const path = await ensureWorktree(ctx, epicBranch(id), epicWorktreeName(id));
  const file = epicDocPath(await pathsAt(ctx.root), id);
  mkdirSync(dirname(join(path, file)), { recursive: true });
  writeFileSync(join(path, file), text.endsWith("\n") ? text : `${text}\n`);
  const { pushed } = await commitPaths(path, epicBranch(id), [file], message);
  if (!pushed) throw new Error("there is no origin to push the epic's branch to");
}

/**
 * `epic new`: the epic's document on its own branch, `work.created`, and G1
 * opened (a gate message and the change that is the branch). The AI that
 * wrote it is done; a person answers by merging.
 */
export async function epicNew(
  ctx: Ctx,
  id: string,
  text: string,
  from: string,
): Promise<{ work: string; branch: string; worktree: string; gate: string; change: string }> {
  const doc = parseEpicDoc(text);
  if (doc.id !== id) throw new Error(`the document is epic ${doc.id}, not ${id}`);
  assertSupported(doc);
  const known = await configuredComponents(ctx.root);
  for (const s of doc.specs)
    if (known && !known.includes(s.component))
      throw new Error(
        `spec ${s.id}: ${s.component} is not a configured component (${known.join(", ")})`,
      );
  const st = await loadState(ctx, { ingest: false });
  if (st.derived.works[id])
    throw new Error(`the work ${id} exists: revise it with \`epic revise\``);

  await commitDoc(ctx, id, text, `epic ${id}: ${doc.title}`);
  const component = doc.specs[0]?.component ?? "";
  await appendEvent(
    ctx,
    "work.created",
    { kind: "work", id },
    {
      work: id,
      workKind: "epic",
      component,
      from,
      cases: [],
    },
  );
  const fresh = await loadState(ctx, { ingest: false });
  const gate = await openGate(ctx, fresh.derived, {
    about: { kind: "work", id },
    gate: "G1",
    branch: epicBranch(id),
    what: `accept epic ${id}: ${doc.title}`,
  });
  return {
    work: id,
    branch: gate.branch,
    worktree: worktreePath(ctx.main, epicWorktreeName(id)),
    gate: gate.message,
    change: gate.change,
  };
}

/**
 * `epic revise`: the epic is still a draft (before G1), so the AI rewrites
 * it. The branch gets a new commit; when the last G1 was answered No-Go, a
 * new round of the gate opens. While it is still open, the change is the
 * branch and carries the new commit by itself.
 */
export async function epicRevise(
  ctx: Ctx,
  id: string,
  text: string,
): Promise<{ work: string; branch: string; reopened: boolean; gate?: string }> {
  const doc = parseEpicDoc(text);
  if (doc.id !== id) throw new Error(`the document is epic ${doc.id}, not ${id}`);
  assertSupported(doc);
  const st = await loadState(ctx, { ingest: true });
  const w = st.derived.works[id];
  if (w?.kind !== "epic") throw new Error(`there is no epic ${id}: create it with \`epic new\``);
  if (w.state !== "before-g1")
    throw new Error(`epic ${id} is ${w.state}: only a draft before G1 is rewritten here`);
  await commitDoc(ctx, id, text, `epic ${id}: revised`);
  const open = st.derived.open.find(
    (m) =>
      m.messageKind === "gate" && m.gate === "G1" && m.about.kind === "work" && m.about.id === id,
  );
  if (open) return { work: id, branch: epicBranch(id), reopened: false, gate: open.id };
  const gate = await openGate(ctx, st.derived, {
    about: { kind: "work", id },
    gate: "G1",
    branch: epicBranch(id),
    what: `accept epic ${id}: ${doc.title}`,
  });
  return { work: id, branch: gate.branch, reopened: true, gate: gate.message };
}

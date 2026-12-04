import { existsSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { loadConfig } from "../config.js";
import { commitPaths, git, gitUserEmail, workBranch } from "../git.js";
import type { Reaction, ReactionKind } from "../host/host.js";
import type { Io } from "../io.js";
import {
  gateComments,
  hostReactions,
  REACTION_KINDS,
  reactionFile,
  reactionsDir,
  SESSION,
  sessionReactions,
  triesOf,
  tryBranch,
} from "../reaction.js";
import { repoRoot } from "../repo.js";
import { assertInsideRepository, writeInside } from "../safe-write.js";
import { fsTree } from "../tree.js";
import { runsOn, workBranchName } from "../work.js";
import { openChangeOf, readBody } from "./change.js";
import { addWorktree, existingWorktree } from "./worktree.js";

export interface ReactionOptions {
  json: boolean;
  reaction?: string | undefined;
  kind?: string | undefined;
  who?: string | undefined;
  bodyFile?: string | undefined;
}

/** Every reaction of the work in this checkout: on its open changes, and given in a session. */
async function gather(io: Io, id: string) {
  const { root, all } = await openChangeOf(io, id);
  const config = await loadConfig(root);
  const where = new Map<string, (typeof all)[number]>();
  const reactions: (Reaction & { from: "host" | "session" })[] = [];
  const unread: string[] = [];
  for (const c of all) {
    const got = await hostReactions(c.host, c.change, config);
    if (got.unread) unread.push(`${c.change.url}: ${got.unread}`);
    for (const r of got.reactions) {
      where.set(r.id, c);
      reactions.push({ ...r, from: "host" });
    }
  }
  for (const r of await sessionReactions(fsTree(root), id))
    reactions.push({ ...r, from: "session" });
  reactions.sort((a, b) => a.at.localeCompare(b.at));
  return { root, reactions, where, unread };
}

/**
 * `cupola reaction list <work>`: the reactions of the work's gate, oldest
 * first, from its changes and from sessions: each with whether it is
 * answered, and `gate` for the comments a No-Go takes in (those given since
 * the last No-Go was processed). `pending` lists the ones not processed yet.
 */
export async function reactionList(io: Io, id: string, opts: ReactionOptions): Promise<number> {
  const { root, reactions, unread } = await gather(io, id);
  const taken = new Set(gateComments(reactions).map((r) => r.id));
  const shown = reactions.map((r) => ({
    id: r.id,
    kind: r.kind,
    who: r.author,
    at: r.at,
    body: r.body,
    place: r.place,
    answered: r.answered,
    from: r.from,
    ...(taken.has(r.id) ? { gate: true } : {}),
  }));
  const pending = shown.filter((r) => !r.answered).map((r) => r.id);
  const tries = await triesOf(root, id);
  if (opts.json) {
    io.out(
      JSON.stringify({ reactions: shown, pending, tries, ...(unread.length ? { unread } : {}) }),
    );
    return 0;
  }
  io.out(`${pending.length} not processed${tries.length ? `; tries: ${tries.join(", ")}` : ""}`);
  for (const r of shown)
    io.out(
      `  ${r.id} ${r.kind} by ${r.who}${r.answered ? " (answered)" : ""}: ${r.body.split("\n")[0] ?? ""}`,
    );
  for (const u of unread) io.out(`  not read: ${u}`);
  return 0;
}

/**
 * `cupola reaction reply <work> --reaction <id> --body-file <f>`: answers a
 * reaction, which processes it. On the change, the reply goes there; a
 * session's reaction has its file removed (the reply is the session's report).
 */
export async function reactionReply(io: Io, id: string, opts: ReactionOptions): Promise<number> {
  if (!opts.reaction) throw new Error("give the reaction to answer: --reaction <id>");
  if (opts.reaction.startsWith(SESSION)) {
    const root = await repoRoot(io.cwd);
    const branch = await workBranch(root);
    if (!runsOn(branch, id))
      throw new Error(`${id} is on ${workBranchName(id)}, but this checkout is on ${branch}`);
    const n = opts.reaction.slice(SESSION.length);
    const file = join(reactionsDir(id), `${n}.md`);
    if (!/^\d+$/.test(n) || !existsSync(join(root, file)))
      throw new Error(`no reaction ${opts.reaction} of ${id} waits in this checkout`);
    await rm(assertInsideRepository(root, file));
    await commitPaths(root, branch, [file], `cupola: ${id}: reaction ${n} processed`);
    io.out(opts.json ? JSON.stringify({ answered: opts.reaction }) : `processed ${opts.reaction}`);
    return 0;
  }
  if (!opts.bodyFile) throw new Error("give the reply: --body-file <file>");
  const body = await readBody(io.cwd, opts.bodyFile);
  const { reactions, where } = await gather(io, id);
  const r = reactions.find((x) => x.id === opts.reaction);
  const c = where.get(opts.reaction);
  if (!r || !c) throw new Error(`no reaction ${opts.reaction} on the changes of ${id}`);
  await c.host.reply(c.change.number, r.id, body);
  io.out(opts.json ? JSON.stringify({ answered: r.id }) : `answered ${r.id}`);
  return 0;
}

/**
 * `cupola reaction add <work> --kind comment|try|no-go [--body-file <f>] [--who <name>]`:
 * keeps a reaction given in a session outside a gate (or to a work whose host
 * takes none) for the next gate, as a file on the work's branch.
 */
export async function reactionAdd(io: Io, id: string, opts: ReactionOptions): Promise<number> {
  const kind = (opts.kind ?? "") as ReactionKind;
  if (!REACTION_KINDS.includes(kind))
    throw new Error(`give its kind: --kind ${REACTION_KINDS.join("|")}`);
  if (!opts.bodyFile && kind !== "no-go") throw new Error("give its words: --body-file <file>");
  const body = opts.bodyFile ? await readFile(resolve(io.cwd, opts.bodyFile), "utf8") : "";
  if (body.includes("{{")) throw new Error(`${opts.bodyFile} still has template placeholders`);
  const root = await repoRoot(io.cwd);
  const branch = await workBranch(root);
  if (!runsOn(branch, id))
    throw new Error(`${id} is on ${workBranchName(id)}, but this checkout is on ${branch}`);
  const dir = reactionsDir(id);
  const taken = (await fsTree(root).list(dir))
    .map((f) => Number(/^(\d+)\.md$/.exec(f)?.[1] ?? 0))
    .filter((n) => n > 0);
  // Numbers are never reused while the branch remembers them: a processed one is gone from the
  // directory, but not from its history.
  const history = await git(root, [
    "log",
    "--format=%s",
    "--fixed-strings",
    `--grep=cupola: ${id}: reaction `,
  ]);
  const used = [...history.matchAll(/reaction (\d+)/g)].map((m) => Number(m[1]));
  const n = Math.max(0, ...taken, ...used) + 1;
  const who = opts.who ?? (await gitUserEmail(root));
  const at = (io.now?.() ?? new Date()).toISOString();
  const file = join(dir, `${n}.md`);
  await writeInside(root, file, reactionFile(n, kind, who, at, body));
  await commitPaths(root, branch, [file], `cupola: ${id}: reaction ${n} kept for the gate`);
  const out = { reaction: `${SESSION}${n}`, kind, who, at, file };
  io.out(opts.json ? JSON.stringify(out) : `kept ${out.reaction} (${kind}) for the next gate`);
  return 0;
}

/**
 * `cupola try start <work>`: a try of the work in this checkout — the next
 * try branch, from the head of its change, pushed, in a worktree next to this
 * one. The work and its status do not change.
 */
export async function tryStart(io: Io, id: string, opts: ReactionOptions): Promise<number> {
  const root = await repoRoot(io.cwd);
  const branch = await workBranch(root);
  if (!runsOn(branch, id))
    throw new Error(`${id} is on ${workBranchName(id)}, but this checkout is on ${branch}`);
  await git(root, [
    "fetch",
    "--quiet",
    "origin",
    `+refs/heads/${branch}:refs/remotes/origin/${branch}`,
  ]);
  const n = Math.max(0, ...(await triesOf(root, id))) + 1;
  const name = tryBranch(id, n);
  const path = join(dirname(root), `${id}-try-${n}`);
  await addWorktree(root, path, name, { from: `origin/${branch}` });
  await git(path, ["push", "--quiet", "-u", "origin", `HEAD:refs/heads/${name}`]);
  const out = { try: n, branch: name, path, from: branch };
  io.out(opts.json ? JSON.stringify(out) : `try-${n} on ${name} at ${path}`);
  return 0;
}

/**
 * `cupola try remove <work>`: deletes the work's tries — their branches on
 * origin and here, and their worktrees — once its gate is passed.
 */
export async function tryRemove(io: Io, id: string, opts: ReactionOptions): Promise<number> {
  const root = await repoRoot(io.cwd);
  const removed: string[] = [];
  for (const n of await triesOf(root, id)) {
    const name = tryBranch(id, n);
    const path = await existingWorktree(root, name);
    if (path) await git(root, ["worktree", "remove", "--force", path]);
    await git(root, ["branch", "-D", name]).catch(() => "");
    await git(root, ["push", "--quiet", "origin", "--delete", name]);
    removed.push(name);
  }
  io.out(opts.json ? JSON.stringify({ removed }) : `removed ${removed.length} tries`);
  return 0;
}

import { appendFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { baseOf, type Config, loadConfig } from "./config.ts";
import {
  BEHAVIORS,
  type Behavior,
  behaviorIdOf,
  type Change,
  changesOf,
  parseBehavior,
} from "./core/behavior.ts";
import {
  AFTER_AGREEMENT,
  branchOf,
  briefFile,
  briefSection,
  type EpicRef,
  epicFile,
  epicOfBranch,
  parseEpicId,
  prototypeOf,
  reviewsDir,
  scenariosFile,
  WORKTREES,
} from "./core/epic.ts";
import { type EpicFacts, type Review, type Stage, stageOf } from "./core/review.ts";
import { parseScenarios, type Scenario } from "./core/scenario.ts";
import { statusText } from "./core/status.ts";
import { run } from "./exec.ts";
import {
  currentBranch,
  fetch,
  git,
  hasOrigin,
  isAncestor,
  mainCheckout,
  mergeBase,
  moveBranch,
  rootOf,
  sha,
  tip,
  worktrees,
} from "./git.ts";
import { githubHost } from "./hosts/github.ts";
import type { Host } from "./hosts/host.ts";
import { localHost } from "./hosts/local.ts";
import { readReviews, recordReviews } from "./reviews.ts";

export interface Ctx {
  /** The checkout the command runs in. */
  here: string;
  /** The repository's main checkout. */
  root: string;
  config: Config;
  base: string;
  host: Host;
}

export async function context(cwd: string): Promise<Ctx> {
  const here = await rootOf(cwd);
  const root = await mainCheckout(here);
  const config = await loadConfig(root);
  const base = await baseOf(root, config);
  const host = config.mode === "github" ? await githubHost(root) : localHost(root, base);
  return { here, root, config, base, host };
}

/** The epic an argument names (`3-todo-filter`, `epic/3-todo-filter`, or a case number), else the checkout's. */
export async function resolveEpic(ctx: Ctx, arg: string | undefined): Promise<EpicRef> {
  if (arg === undefined) {
    const epic = epicOfBranch(await currentBranch(ctx.here));
    if (!epic) throw new Error("どのエピックか指定してください（例: 3-todo-filter）");
    return epic;
  }
  const named = parseEpicId(arg.replace(/^(?:epic|prototype)\//, ""));
  if (named) return named;
  if (/^\d+$/.test(arg)) {
    await fetch(ctx.root);
    const refs = await git(ctx.root, [
      "for-each-ref",
      "--format=%(refname:lstrip=-1)",
      `refs/heads/epic/${arg}-*`,
      `refs/remotes/origin/epic/${arg}-*`,
    ]);
    const ids = [...new Set(refs.split("\n").filter((x) => x !== ""))];
    if (ids.length === 1 && ids[0]) return parseEpicId(ids[0]) as EpicRef;
    if (ids.length > 1)
      throw new Error(`ケース ${arg} のエピックが複数あります: ${ids.join(", ")}`);
    throw new Error(`ケース ${arg} のエピックはまだありません`);
  }
  throw new Error(`エピックの名前の形が違います: ${arg}`);
}

const exists = async (cwd: string, spec: string) =>
  (await run("git", ["cat-file", "-e", spec], { cwd })).code === 0;

export interface Facts extends EpicFacts {
  epic: EpicRef;
  /** The branch the work is on now: the prototype's until its documents are agreed on. */
  branch: string;
  tip: string;
  /** The version of the documents that later changes to them are told against. */
  since: string;
  /** Something was built since the agreement. */
  built: boolean;
  stage: Stage;
}

/** Everything Cupola knows about an epic, read fresh from git and the host. */
export async function factsOf(ctx: Ctx, epic: EpicRef): Promise<Facts> {
  await fetch(ctx.root);
  const main = await tip(ctx.root, branchOf(epic));
  // Nothing is on the epic's branch before the agreement, so having the documents is being agreed.
  const agreed = main !== undefined && (await exists(ctx.root, `${main}:${epicFile(epic)}`));
  const branch = agreed ? branchOf(epic) : prototypeOf(epic);
  const at = agreed ? main : await tip(ctx.root, branch);
  if (!at) throw new Error(`${branch} がありません`);
  const since = await documentsCameAt(ctx.root, epic, at);
  const head = await workAt(ctx.root, epic, at);
  const baseTip = await tip(ctx.root, ctx.base);
  const facts = {
    sealed: since !== undefined,
    merged:
      agreed &&
      ((baseTip !== undefined && (await isAncestor(ctx.root, head, baseTip))) ||
        (await ctx.host.merged(branch))),
    agreed,
    head,
    reviews: await readReviews(ctx.root, epic, at),
  };
  return {
    ...facts,
    epic,
    branch,
    tip: at,
    since: since ?? at,
    built: agreed && head !== since,
    stage: stageOf(facts),
  };
}

/** The commit that brought the epic's documents to a branch: its seal, or on epic/ the agreement. */
async function documentsCameAt(
  root: string,
  epic: EpicRef,
  at: string,
): Promise<string | undefined> {
  const log = await git(root, ["log", "--diff-filter=A", "--format=%H", at, "--", epicFile(epic)]);
  return log.split("\n").at(-1) || undefined;
}

/**
 * Keeps the epic's branch, empty until the agreement, at the base its prototype is made on: the
 * prototype's pull request then shows its own changes alone, and the documents land on that base.
 * Returns where it stands, or undefined when something was written on it.
 */
export async function followBase(ctx: Ctx, f: Facts): Promise<string | undefined> {
  const branch = branchOf(f.epic);
  const at = await tip(ctx.root, branch);
  const baseTip = await tip(ctx.root, ctx.base);
  const took = baseTip && (await mergeBase(ctx.root, f.tip, baseTip));
  if (!at || !took || !(await isAncestor(ctx.root, at, took))) return undefined;
  if (at !== took && !(await moveBranch(ctx.root, branch, at, took)))
    throw new Error(`${branch} が動いたので、もう一度やり直してください`);
  return took;
}

/**
 * The last commit of the epic's own work at `rev`: the newest that is not only a review file.
 * A review is of the work, so this is also the commit a review given at `rev` is about.
 */
export async function workAt(root: string, epic: EpicRef, rev: string): Promise<string> {
  const log = await git(root, ["log", "--format=%x00%H", "--name-only", rev]);
  const reviews = `${reviewsDir(epic)}/`;
  for (const entry of log.split("\0").slice(1)) {
    const [hash = "", ...files] = entry.split("\n").filter((x) => x !== "");
    if (!files.every((file) => file.startsWith(reviews)) || files.length === 0) return hash;
  }
  return rev;
}

/**
 * Records reviews on the branch the work is on. That pushes the commits under them too, so work
 * no wait has found ready yet must not be open to merge.
 */
export async function record(ctx: Ctx, f: Facts, reviews: Review[]): Promise<void> {
  if (f.agreed && f.tip !== (await sha(ctx.root, `refs/remotes/origin/${f.branch}`)))
    await ctx.host.hold(f.branch);
  await recordReviews(ctx.root, f.epic, f.branch, reviews);
}

/** Takes in reviews given on the host, then reads the epic: what wait, review and merge go by. */
export async function syncedFacts(ctx: Ctx, epic: EpicRef): Promise<Facts> {
  const f = await factsOf(ctx, epic);
  if (!f.sealed || f.stage === "merged") return f;
  const given = await ctx.host.incoming(f.branch);
  if (f.agreed) given.push(...(await lateOnPrototype(ctx, epic)));
  const known = new Set(f.reviews.map((r) => r.ref));
  const fresh = given.filter((r) => !known.has(r.ref));
  if (fresh.length === 0) return f;
  const anchored = await Promise.all(
    fresh.map(async (r) =>
      (await exists(ctx.root, `${r.commit}^{commit}`))
        ? { ...r, commit: await workAt(ctx.root, epic, r.commit) }
        : r,
    ),
  );
  await record(ctx, f, anchored);
  return factsOf(ctx, epic);
}

/**
 * What is on the prototype now that its documents were carried: a review given or being written
 * just then landed there, and is still a person's word on the epic.
 */
async function lateOnPrototype(ctx: Ctx, epic: EpicRef): Promise<Review[]> {
  const branch = prototypeOf(epic);
  const at = await tip(ctx.root, branch);
  if (!at) return [];
  return [
    ...(await readReviews(ctx.root, epic, at)),
    ...(await ctx.host.incoming(branch, { closed: true })),
  ];
}

/** A file of the epic as it stands on its branch. */
export async function readAt(ctx: Ctx, at: string, path: string): Promise<string | undefined> {
  const r = await run("git", ["show", `${at}:${path}`], { cwd: ctx.root });
  return r.code === 0 ? r.stdout : undefined;
}

export async function scenariosAt(ctx: Ctx, f: Facts): Promise<Scenario[]> {
  return parseScenarios((await readAt(ctx, f.tip, scenariosFile(f.epic))) ?? "");
}

export const briefAt = (ctx: Ctx, f: Facts) => readAt(ctx, f.tip, briefFile(f.epic));

/** Behaviors as they are written at a commit. */
export async function behaviorsAt(ctx: Ctx, at: string): Promise<Behavior[]> {
  const list = await git(ctx.root, ["ls-tree", "-r", "-z", "--name-only", at, "--", BEHAVIORS]);
  const out: Behavior[] = [];
  for (const path of list.split("\0")) {
    const id = behaviorIdOf(path);
    if (id) out.push(parseBehavior(id, (await readAt(ctx, at, path)) ?? ""));
  }
  return out;
}

/**
 * What changed in the behaviors since the epic was sealed (a prototype) or agreed on (what is
 * built), leaving out what only came in with the base.
 */
export async function documentChanges(ctx: Ctx, f: Facts): Promise<Change[]> {
  const after = await behaviorsAt(ctx, f.tip);
  const changes = changesOf(await behaviorsAt(ctx, f.since), after);
  const baseTip = await tip(ctx.root, ctx.base);
  if (changes.length === 0 || !baseTip) return changes;
  const took = await mergeBase(ctx.root, f.tip, baseTip);
  if (!took || (await isAncestor(ctx.root, took, f.since))) return changes;
  const differs = new Set(changesOf(await behaviorsAt(ctx, took), after).map((c) => c.id));
  return changes.filter((c) => differs.has(c.id));
}

/** Changes to the documents the brief gives no reason for: people are not handed these. */
export function unexplained(f: Facts, brief: string, changes: Change[]): Change[] {
  const said = f.agreed ? briefSection(brief, AFTER_AGREEMENT) : brief;
  return changes.filter((c) => !said.includes(c.id));
}

/** The worktree of a branch, if it has one. */
export async function foundWorktree(ctx: Ctx, branch: string): Promise<string | undefined> {
  return (await worktrees(ctx.root)).find((w) => w.branch === branch)?.path;
}

/** The worktree the epic's work is in now. */
export const workplaceOf = (ctx: Ctx, f: Facts) => worktreeOf(ctx, f.epic, f.branch);

/** The worktree of one of the epic's branches, made when it has none; git does not see them. */
export async function worktreeOf(ctx: Ctx, epic: EpicRef, branch: string): Promise<string> {
  const found = await foundWorktree(ctx, branch);
  if (found) return found;
  const common = await git(ctx.root, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  const exclude = join(common, "info", "exclude");
  const line = `/${WORKTREES}/`;
  const current = await readFile(exclude, "utf8").catch(() => "");
  if (!current.split("\n").includes(line)) {
    await appendFile(exclude, `${current === "" || current.endsWith("\n") ? "" : "\n"}${line}\n`);
  }
  const name = branch === prototypeOf(epic) ? `${epic.id}-prototype` : epic.id;
  const path = join(ctx.root, WORKTREES, name);
  const local = await run("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], {
    cwd: ctx.root,
  });
  if (local.code === 0) await git(ctx.root, ["worktree", "add", "--quiet", path, branch]);
  else if (await hasOrigin(ctx.root)) {
    await git(ctx.root, [
      "worktree",
      "add",
      "--quiet",
      "--track",
      "-b",
      branch,
      path,
      `origin/${branch}`,
    ]);
  } else throw new Error(`${branch} がありません`);
  return path;
}

/** The configuration as the epic's own checkout has it, since an epic may change it. */
export async function configAt(ctx: Ctx, checkout: string): Promise<Config> {
  return loadConfig(checkout).catch(() => ctx.config);
}

/** Makes the epic's window (the pull request on GitHub) show where it stands now. */
export async function show(ctx: Ctx, f: Facts, waiting: "review" | "merge" | undefined) {
  const epicMd = (await readAt(ctx, f.tip, epicFile(f.epic))) ?? "";
  const said = /^> (.+)$/m.exec(epicMd)?.[1] ?? "";
  const isPrototype = f.branch === prototypeOf(f.epic);
  if (isPrototype) await followBase(ctx, f);
  const changes = waiting === undefined ? [] : await documentChanges(ctx, f);
  const list =
    changes.length === 0
      ? ""
      : `\n\n## ${changesTitle(f)}\n\n${changes.map((c) => `- ${c.text}（${c.id}）`).join("\n")}`;
  return ctx.host.show({
    branch: f.branch,
    // A prototype is shown against the epic's branch, so it can never land in the base by mistake.
    base: isPrototype ? branchOf(f.epic) : ctx.base,
    title: `${isPrototype ? "プロトタイプ " : ""}${f.epic.id}: ${said.length > 60 ? `${said.slice(0, 59)}…` : said}`,
    brief: `${(await briefAt(ctx, f)) ?? ""}${list}`,
    status: statusText(f.stage, waiting, f.epic.id),
    ready: waiting === "merge",
    merged: f.stage === "merged",
  });
}

export const changesTitle = (f: Facts) =>
  f.agreed ? "合意のあとに変わった文書" : "封じてから変わった文書";

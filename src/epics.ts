import { appendFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { baseOf, type Config, loadConfig } from "./config.ts";
import {
  branchOf,
  briefFile,
  type EpicRef,
  epicFile,
  parseEpicId,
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
  rootOf,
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
    const branch = await currentBranch(ctx.here);
    const epic = branch?.startsWith("epic/") ? parseEpicId(branch.slice(5)) : undefined;
    if (!epic) throw new Error("どのエピックか指定してください（例: 3-todo-filter）");
    return epic;
  }
  const named = parseEpicId(arg.replace(/^epic\//, ""));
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
  branch: string;
  tip: string;
  stage: Stage;
}

/** Everything Cupola knows about an epic, read fresh from git and the host. */
export async function factsOf(ctx: Ctx, epic: EpicRef): Promise<Facts> {
  await fetch(ctx.root);
  const branch = branchOf(epic);
  const at = await tip(ctx.root, branch);
  if (!at) throw new Error(`${branch} がありません`);
  const sealed = await exists(ctx.root, `${at}:${epicFile(epic)}`);
  const head = await workAt(ctx.root, epic, at);
  const baseTip = await tip(ctx.root, ctx.base);
  const merged =
    sealed &&
    ((baseTip !== undefined && (await isAncestor(ctx.root, head, baseTip))) ||
      (await ctx.host.merged(epic)));
  const reviews: Review[] = sealed ? await readReviews(ctx.root, epic, at) : [];
  const facts = { sealed, merged, head, reviews };
  return { ...facts, epic, branch, tip: at, stage: stageOf(facts) };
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

/** Takes in reviews given on the host, then reads the epic: what wait, review and merge go by. */
export async function syncedFacts(ctx: Ctx, epic: EpicRef): Promise<Facts> {
  const f = await factsOf(ctx, epic);
  if (!f.sealed || f.stage === "merged") return f;
  const known = new Set(f.reviews.map((r) => r.ref).filter((x) => x !== undefined));
  const fresh = (await ctx.host.incoming(epic)).filter((r) => r.ref && !known.has(r.ref));
  if (fresh.length === 0) return f;
  const anchored = await Promise.all(
    fresh.map(async (r) =>
      (await exists(ctx.root, `${r.commit}^{commit}`))
        ? { ...r, commit: await workAt(ctx.root, epic, r.commit) }
        : r,
    ),
  );
  await recordReviews(ctx.root, epic, anchored);
  return factsOf(ctx, epic);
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

/** The epic's worktree, if it has one. */
export async function foundWorktree(ctx: Ctx, epic: EpicRef): Promise<string | undefined> {
  return (await worktrees(ctx.root)).find((w) => w.branch === branchOf(epic))?.path;
}

/** The epic's worktree, made when it has none; worktrees stay out of git's sight. */
export async function worktreeOf(ctx: Ctx, epic: EpicRef): Promise<string> {
  const branch = branchOf(epic);
  const found = await foundWorktree(ctx, epic);
  if (found) return found;
  const common = await git(ctx.root, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  const exclude = join(common, "info", "exclude");
  const line = `/${WORKTREES}/`;
  const current = await readFile(exclude, "utf8").catch(() => "");
  if (!current.split("\n").includes(line)) {
    await appendFile(exclude, `${current === "" || current.endsWith("\n") ? "" : "\n"}${line}\n`);
  }
  const path = join(ctx.root, WORKTREES, epic.id);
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
  return ctx.host.show({
    epic: f.epic,
    branch: f.branch,
    base: ctx.base,
    title: `${f.epic.id}: ${said.length > 60 ? `${said.slice(0, 59)}…` : said}`,
    brief: await briefAt(ctx, f),
    status: statusText(f.stage, waiting, f.epic.id),
    ready: waiting === "merge",
    merged: f.stage === "merged",
  });
}

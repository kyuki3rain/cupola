import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { appendFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { baseOf, CONFIG, type Config, loadConfig } from "./config.ts";
import { BEHAVIORS } from "./core/behavior.ts";
import { CASES, QUEUE, titleOf } from "./core/case.ts";
import {
  branchOf,
  briefFile,
  captureOf,
  caseIn,
  type EpicRef,
  epicFile,
  epicOfBranch,
  folderOf,
  logDir,
  parseEpicId,
  prototypeOf,
  scenariosFile,
  WORKTREES,
} from "./core/epic.ts";
import {
  type Act,
  apply,
  type Event,
  inOrder,
  mergeRefusal,
  type Place,
  refusal,
  type State,
  stateOf,
} from "./core/flow.ts";
import { parseScenarios, type Scenario } from "./core/scenario.ts";
import { closedText, extraOf, statusText } from "./core/status.ts";
import { run } from "./exec.ts";
import {
  carryPaths,
  catchUp,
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
  sharedTip,
  tip,
  userName,
  worktrees,
} from "./git.ts";
import { githubHost } from "./hosts/github.ts";
import type { Host } from "./hosts/host.ts";
import { localHost } from "./hosts/local.ts";
import { logFiles, readLog, writeLog } from "./log.ts";
import { t } from "./say.ts";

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
    if (!epic)
      throw new Error(
        t(
          "Say which epic (such as 3-todo-filter)",
          "どのエピックか指定してください（例: 3-todo-filter）",
        ),
      );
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
      throw new Error(
        t(
          `Case ${arg} has several epics: ${ids.join(", ")}`,
          `ケース ${arg} のエピックが複数あります: ${ids.join(", ")}`,
        ),
      );
    throw new Error(t(`Case ${arg} has no epic yet`, `ケース ${arg} のエピックはまだありません`));
  }
  throw new Error(
    t(`This is not the name of an epic: ${arg}`, `エピックの名前の形が違います: ${arg}`),
  );
}

const exists = async (cwd: string, spec: string) =>
  (await run("git", ["cat-file", "-e", spec], { cwd })).code === 0;

/** The base everyone builds on. Commits of this checkout alone are not part of it. */
export const baseTipOf = (ctx: Ctx) => sharedTip(ctx.root, ctx.base);

export interface Facts {
  epic: EpicRef;
  /** The epic's documents are written: `cupola epic` was given in its worktree. */
  sealed: boolean;
  merged: boolean;
  /** What was said and done, in order, and what follows from it. */
  events: Event[];
  state: State;
  /** The branch the work is on now, and where it stands. */
  branch: string;
  tip: string;
  /** The newest version: the last commit of the work, leaving out the record. */
  head: string;
}

/** Everything Cupola knows about an epic, read fresh from git and the host. */
export async function factsOf(ctx: Ctx, epic: EpicRef): Promise<Facts> {
  await fetch(ctx.root);
  const tips = {
    prototype: await tip(ctx.root, prototypeOf(epic)),
    epic: await tip(ctx.root, branchOf(epic)),
  };
  // Something said while the documents were being taken over may be on either branch.
  const byRef = new Map<string, Event>();
  for (const at of [tips.prototype, tips.epic])
    if (at) for (const e of await readLog(ctx.root, epic, at)) byRef.set(e.ref, e);
  const events = inOrder([...byRef.values()]);
  const state = stateOf(events);
  const branch = state.place === "epic" ? branchOf(epic) : prototypeOf(epic);
  const at = tips[state.place];
  if (!at) throw new Error(t(`There is no ${branch}`, `${branch} がありません`));
  const head = await workAt(ctx.root, epic, at);
  const baseTip = await baseTipOf(ctx);
  return {
    epic,
    sealed: await exists(ctx.root, `${at}:${epicFile(epic)}`),
    merged:
      state.place === "epic" &&
      ((baseTip !== undefined && (await isAncestor(ctx.root, head, baseTip))) ||
        (await ctx.host.merged(branch))),
    events,
    state,
    branch,
    tip: at,
    head,
  };
}

/**
 * The last commit of the epic's own work at `rev`: the newest that is not only the record. A review
 * is of the work, so this is also the version a review given at `rev` is about.
 */
export async function workAt(root: string, epic: EpicRef, rev: string): Promise<string> {
  const log = await git(root, ["log", "--format=%x00%H", "--name-only", rev]);
  const record = `${logDir(epic)}/`;
  for (const entry of log.split("\0").slice(1)) {
    const [hash = "", ...files] = entry.split("\n").filter((x) => x !== "");
    if (!files.every((file) => file.startsWith(record)) || files.length === 0) return hash;
  }
  return rev;
}

/** An act as an event: after everything recorded so far, whatever the clocks say. */
function eventOf(events: Event[], act: Act, by: string, ref?: string): Event {
  const last = Date.parse(events.at(-1)?.at ?? "") || 0;
  const at = new Date(Math.max(Date.now(), last + 1)).toISOString();
  return { ...act, by, at, ref: ref ?? `cli-${randomBytes(4).toString("hex")}` };
}

/**
 * Records events where the work is. That pushes the commits under them too, so work that has not
 * been offered yet must not be open to merge; nor must work whose agreement they take back.
 */
async function record(ctx: Ctx, f: Facts, events: Event[]): Promise<void> {
  const unseen = f.tip !== (await sha(ctx.root, `refs/remotes/origin/${f.branch}`));
  const after = events.reduce(apply, f.state);
  const takenBack = f.state.finish === f.head && mergeRefusal(after, f.head, false) !== undefined;
  if (f.state.place === "epic" && (unseen || takenBack)) await ctx.host.hold(f.branch);
  await writeLog(ctx.root, f.epic, f.branch, events);
}

/** Records one act, or says why it is not taken; then reads the epic again. */
export async function perform(ctx: Ctx, f: Facts, act: Act): Promise<Facts> {
  if (f.merged)
    throw new Error(t(`${f.epic.id} is merged already`, `${f.epic.id} はもうマージされています`));
  const why = refusal(f.state, act, f.head);
  // The words of an approve that is not taken, or of an answer to a question no longer asked, are
  // still a person's word on the epic.
  const gone =
    act.kind === "answer" &&
    f.state.questions.some((q) => q.number === act.question && q.state !== "open");
  const kept = (act.kind === "approve" || gone) && act.text.trim() !== "";
  if (why === undefined || kept) {
    const event: Act =
      why === undefined
        ? act
        : act.kind === "answer"
          ? {
              kind: "comment",
              text: t(
                `To question ${act.question}: ${act.text}`,
                `問い ${act.question} に: ${act.text}`,
              ),
            }
          : ({ ...act, refused: why } as Act);
    await record(ctx, f, [eventOf(f.events, event, await userName(ctx.root))]);
  }
  if (why !== undefined)
    throw new Error(
      kept
        ? t(`${why} (the words with it are recorded)`, `${why}（添えられた言葉は記録しました）`)
        : why,
    );
  return syncedFacts(ctx, f.epic);
}

/** The checkout the command runs in may be gone: a merge removes it while a wait there goes on. */
async function catchUpHere(ctx: Ctx, epic: EpicRef): Promise<void> {
  try {
    if (epicOfBranch(await currentBranch(ctx.here))?.id !== epic.id) return;
    await fetch(ctx.here);
    await catchUp(ctx.here);
  } catch (e) {
    if (existsSync(ctx.here)) throw e;
  }
}

/** Takes in what was said on the host, and takes the documents where the work goes on. */
export async function syncedFacts(ctx: Ctx, epic: EpicRef): Promise<Facts> {
  await catchUpHere(ctx, epic);
  let f = await factsOf(ctx, epic);
  if (!f.sealed || f.merged) return f;
  const heard = [
    ...(await ctx.host.incoming(prototypeOf(epic), { closed: true })),
    ...(await ctx.host.incoming(branchOf(epic), { closed: true })),
  ].sort((a, b) => a.at.localeCompare(b.at));
  const known = new Set(f.events.map((e) => e.ref));
  const fresh: Event[] = [];
  let state = f.state;
  for (const h of heard.filter((x) => !known.has(x.ref))) {
    let act = h.said;
    if (act.kind === "approve") {
      const there = await exists(ctx.root, `${act.version}^{commit}`);
      const version = there ? await workAt(ctx.root, epic, act.version) : act.version;
      const refused = refusal(state, { ...act, version }, f.head);
      act = { ...act, version, ...(refused === undefined ? {} : { refused }) };
    }
    const e = eventOf([...f.events, ...fresh], act, h.by, h.ref);
    fresh.push(e);
    state = apply(state, e);
  }
  if (fresh.length > 0) {
    await record(ctx, f, fresh);
    f = await factsOf(ctx, epic);
  }
  // Another command here may be taking the documents over too: whoever comes second looks again.
  for (let attempt = 1; ; attempt++) {
    const to: Place = f.state.stage === "use-case" ? "prototype" : "epic";
    if (f.state.place === to) return f;
    try {
      await carry(ctx, f, to);
    } catch (e) {
      if (!(e instanceof Moved) || attempt === 5) throw e;
    }
    f = await factsOf(ctx, epic);
  }
}

/** A branch was moved by someone else between reading and writing it. */
class Moved extends Error {
  constructor(branch: string) {
    super(
      t(`${branch} has moved. Try again`, `${branch} が動いたので、もう一度やり直してください`),
    );
  }
}

/**
 * Takes the epic's documents to the branch the work goes on in, and nothing else: what people
 * agreed on goes on, the prototype's code stays behind; going back, the prototype is made again
 * from the documents as they are by then.
 */
async function carry(ctx: Ctx, f: Facts, to: Place): Promise<void> {
  const branch = to === "epic" ? branchOf(f.epic) : prototypeOf(f.epic);
  const old = await tip(ctx.root, branch);
  const first = to === "epic" && !(await exists(ctx.root, `${old}:${epicFile(f.epic)}`));
  const onto = first ? await followBase(ctx, f) : old;
  if (!onto)
    throw new Error(
      t(
        `${branch} has commits that are not in ${ctx.base}, or is not there. The agreed documents cannot be moved onto it: put that right`,
        `${branch} に、${ctx.base} に無いコミットがあるか、ブランチがありません。合意した文書を移せないので、直してください`,
      ),
    );
  const from = (to === "epic" ? f.state.useCase : undefined) ?? f.tip;
  const carried = eventOf(f.events, { kind: "carried", to }, await userName(ctx.root));
  // How the product is started was found out in the prototype; later each keeps its own.
  const content = first ? await readAt(ctx, from, CONFIG) : undefined;
  const config = content === undefined ? undefined : { content };
  const commit = await carryPaths(
    ctx.root,
    onto,
    from,
    [BEHAVIORS, folderOf(f.epic)],
    to === "epic"
      ? t("cupola: the use cases agreed on", "cupola: 合意したユースケース")
      : t("cupola: back to the use cases", "cupola: ユースケースに戻る"),
    [...logFiles(f.epic, [...f.events, carried]), ...(config ? [{ path: CONFIG, ...config }] : [])],
  );
  if (!(await moveBranch(ctx.root, branch, onto, commit))) throw new Moved(branch);
  if (to === "epic") await ctx.host.retire(prototypeOf(f.epic), closedText(f.epic.id));
  else await ctx.host.hold(branchOf(f.epic));
}

/**
 * Keeps the epic's branch, empty until the use cases are agreed on, at the base its prototype is
 * made on: the prototype's pull request then shows its own changes alone, and the documents land on
 * that base. Returns where it stands, or undefined when something was written on it.
 */
async function followBase(ctx: Ctx, f: Facts): Promise<string | undefined> {
  const branch = branchOf(f.epic);
  const at = await tip(ctx.root, branch);
  const baseTip = await baseTipOf(ctx);
  const took = baseTip && (await mergeBase(ctx.root, f.tip, baseTip));
  if (!at || !took || !(await isAncestor(ctx.root, at, took))) return undefined;
  if (at !== took && !(await moveBranch(ctx.root, branch, at, took))) throw new Moved(branch);
  return took;
}

/** Whether the base has gone on without the epic. New cases and their queue change no product. */
export async function isBehind(ctx: Ctx, f: Facts): Promise<boolean> {
  const baseTip = await baseTipOf(ctx);
  const took = baseTip && (await mergeBase(ctx.root, f.tip, baseTip));
  if (!baseTip || !took || took === baseTip) return false;
  const files = await git(ctx.root, ["diff", "--name-only", "-z", took, baseTip]);
  return files
    .split("\0")
    .some((file) => file !== "" && file !== QUEUE && !file.startsWith(`${CASES}/`));
}

/** Whether what the product does today is written down for the epic, but not in the base yet. */
export async function awaitsCapture(ctx: Ctx, epic: EpicRef): Promise<boolean> {
  const branch = captureOf(epic);
  const at = await tip(ctx.root, branch);
  const baseTip = await baseTipOf(ctx);
  if (!at || !baseTip || (await isAncestor(ctx.root, at, baseTip))) return false;
  return !(await ctx.host.merged(branch));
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
  } else throw new Error(t(`There is no ${branch}`, `${branch} がありません`));
  return path;
}

/** The configuration as the epic's own checkout has it, since an epic may change it. */
export async function configAt(ctx: Ctx, checkout: string): Promise<Config> {
  return loadConfig(checkout).catch(() => ctx.config);
}

/** Makes the epic's window (the pull request on GitHub) show where it stands now. */
export async function show(ctx: Ctx, f: Facts): Promise<string | undefined> {
  const epicMd = (await readAt(ctx, f.tip, epicFile(f.epic))) ?? "";
  const said = titleOf(caseIn(epicMd));
  const isPrototype = f.state.place === "prototype";
  if (isPrototype)
    await followBase(ctx, f).catch((e: unknown) => {
      if (!(e instanceof Moved)) throw e;
    });
  const behind = !isPrototype && !f.merged && (await isBehind(ctx, f));
  const ready = !isPrototype && mergeRefusal(f.state, f.head, behind) === undefined;
  if (!isPrototype && !ready && !f.merged) await ctx.host.hold(f.branch);
  const extra = extraOf(f.events, f.state);
  return ctx.host.show({
    branch: f.branch,
    // A prototype is shown against the epic's branch, so it can never land in the base by mistake.
    base: isPrototype ? branchOf(f.epic) : ctx.base,
    title: `${isPrototype ? t("Prototype ", "プロトタイプ ") : ""}${f.epic.id}: ${said.length > 60 ? `${said.slice(0, 59)}…` : said}`,
    brief: [(await briefAt(ctx, f)) ?? "", extra].filter((x) => x !== "").join("\n\n"),
    meets: isPrototype ? undefined : f.epic.case,
    status: statusText({ ...f, behind }, f.epic.id),
    ready,
    merged: f.merged,
  });
}

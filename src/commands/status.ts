import { codeChanges } from "../code.js";
import { type Config, epicCardsDir, epicPath, type Paths, resolveComponents } from "../config.js";
import { E2E_PROFILE } from "../e2e.js";
import { projectProfile } from "../e2e-project.js";
import { EpicFront, parseEpic } from "../epic.js";
import { git, originDefaultBranch } from "../git.js";
import type { Change, CodeHost } from "../host/host.js";
import { codeHost } from "../host/index.js";
import type { Io } from "../io.js";
import { hostReactions, pendingOf, sessionReactions, triesOf } from "../reaction.js";
import {
  endingCard,
  parseRecord,
  type Record as RunRecord,
  redoFromAcceptance,
} from "../record.js";
import { releaseChanges, releasesOf } from "../release.js";
import { epicBranchName, specName, specNamesOf } from "../spec.js";
import {
  ago,
  askOf,
  blockedBy,
  deriveStatus,
  type GateReactions,
  type StatusResult,
  withReactions,
} from "../status.js";
import type { CaseDoc } from "../tracker/tracker.js";
import { gitTree, type Tree } from "../tree.js";
import {
  findSpecDocument,
  isWorkId,
  MissingWorkError,
  readCards,
  readCardsIn,
  runDir,
  WORK_BRANCH_PREFIX,
  workBranchName,
} from "../work.js";
import { locateWork, type Workspace, workspace } from "../workspace.js";
import { recordsAbort } from "./epic.js";
import { executionStatus, executionsFor } from "./execution.js";
import { environmentsInUse } from "./locks.js";
import { carriedOut, droppedBecause, pendingPlan, redesignToTakeIn } from "./revision.js";
import { trackerOf } from "./work.js";

/**
 * Fetches a branch into its tracking ref. Runners of one epic fetch the same
 * refs at once, and git refuses a ref another fetch has locked: the tracking
 * ref that fetch is writing is then as fresh as this one would be.
 */
export async function fetchOrKeep(root: string, branch: string, tracking: string): Promise<void> {
  try {
    await git(root, ["fetch", "--quiet", "origin", `+${branch}:${tracking}`]);
  } catch (error) {
    if (!(await hasRef(root, tracking))) throw error;
  }
}

async function hasRef(root: string, ref: string): Promise<boolean> {
  try {
    await git(root, ["rev-parse", "--verify", "--quiet", ref]);
    return true;
  } catch {
    return false;
  }
}

/**
 * Where a work item's files are: its branch — origin's copy, or the local one
 * when that holds everything origin has and more (a push that failed) — else
 * the current commit, for a merged item whose branch is gone.
 */
export async function workTree(root: string, branch: string): Promise<{ tree: Tree; ref: string }> {
  const local = `refs/heads/${branch}`;
  const tracking = `refs/remotes/origin/${branch}`;
  const remotes = (await git(root, ["remote"])).split("\n");
  let onOrigin = false;
  if (remotes.includes("origin")) {
    try {
      await git(root, ["ls-remote", "--exit-code", "--heads", "origin", local]);
      onOrigin = true;
    } catch (error) {
      // Exit code 2: origin is reachable and the branch is not on it.
      if ((error as { code?: number }).code !== 2) {
        throw new Error(`cannot reach origin to read ${branch}; try again when it is reachable`);
      }
    }
    if (onOrigin) await fetchOrKeep(root, local, tracking);
  }
  const hasLocal = await hasRef(root, local);
  if (onOrigin) {
    if (hasLocal) {
      try {
        await git(root, ["merge-base", "--is-ancestor", tracking, local]);
        return { tree: gitTree(root, local), ref: local };
      } catch {
        // the local branch lacks origin's commits: origin is the newer account
      }
    }
    return { tree: gitTree(root, tracking), ref: tracking };
  }
  if (hasLocal) return { tree: gitTree(root, local), ref: local };
  return { tree: gitTree(root, "HEAD"), ref: "HEAD" };
}

export async function status(
  io: Io,
  id: string,
  json: boolean,
  /** Only a case: its name may also be a work item's. */
  onlyCase = false,
): Promise<number> {
  // Cases and epics are the hub's: from another repository, read through it.
  const ws = await workspace(io);
  const root = ws.here.isHub ? ws.root : ws.hub.main;
  const config = ws.config;
  let result: StatusResult;
  if (onlyCase) {
    const found = await caseStatus(io, root, config, id);
    if (!found) throw new MissingWorkError(`no case ${id} in the tracker`);
    io.out(json ? JSON.stringify(found) : describe(found));
    return 0;
  }
  try {
    result = await workStatus(io, root, config, id);
  } catch (error) {
    if (!(error instanceof MissingWorkError)) throw error;
    const found = await caseStatus(io, root, config, id);
    if (!found) throw new MissingWorkError(`${error.message}, and no case ${id} in the tracker`);
    result = found;
  }
  io.out(json ? JSON.stringify(result) : describe(result));
  return 0;
}

/** Marks a Log line of a case found not solved at resolution, naming the epics judged. */
const NOT_SOLVED = /<!--\s*cupola:not-solved\s+(\{.*?\})\s*-->/g;

/** The epics a case's Log says resolution already judged not enough. */
export function judgedEpics(caseText: string): Set<string> {
  const judged = new Set<string>();
  for (const m of caseText.matchAll(NOT_SOLVED)) {
    try {
      const epics = (JSON.parse(m[1] ?? "{}") as { epics?: unknown }).epics;
      if (Array.isArray(epics)) for (const e of epics) judged.add(String(e));
    } catch {
      // a marker someone edited by hand: it names nothing
    }
  }
  return judged;
}

/** The marker that `cupola work reopen` appends to the Log line. */
export function notSolvedMarker(epics: string[]): string {
  return `<!-- cupola:not-solved ${JSON.stringify({ epics })} -->`;
}

/**
 * A case's epics with their statuses: the agreed ones — on origin's default
 * branch — that list it, and those under agreement, whose epic change is open
 * and whose draft on its branch lists it. Undefined when the tracker has no
 * such case.
 */
export async function caseEpics(
  io: Io,
  root: string,
  config: Config,
  id: string,
): Promise<{ doc: CaseDoc; epics: NonNullable<StatusResult["epics"]> } | undefined> {
  const doc = await (await trackerOf(io)).show(id);
  if (!doc) return undefined;
  // The tracker may find it by another name (an issue number): the epics list the case's id.
  const caseId = doc.id;
  const base = await originDefaultBranch(root);
  if (!base) throw new Error("cannot tell origin's default branch, where agreed epics are");
  const ref = `refs/remotes/origin/${base}`;
  await git(root, ["fetch", "--quiet", "origin", `+refs/heads/${base}:${ref}`]);
  const agreed = gitTree(root, ref);
  const judged = judgedEpics(doc.text);
  const epics: NonNullable<StatusResult["epics"]> = [];
  for (const epic of (await agreed.dirs(config.paths.epics)).sort()) {
    const raw = await agreed.read(epicPath(config.paths, epic));
    if (raw === undefined) continue;
    const front = EpicFront.safeParse(parseEpic(raw).front);
    if (!front.success || !front.data.cases.includes(caseId)) continue;
    const of = await workStatus(io, root, config, epic);
    const pending = (of.executions ?? []).filter((e) => e.id === null).map((e) => e.runbook);
    epics.push({
      id: epic,
      status: of.status,
      judged: judged.has(epic),
      ...(pending.length > 0 ? { pending } : {}),
    });
  }
  for (const epic of await epicsUnderAgreement(io, root, config, caseId)) {
    if (epics.some((e) => e.id === epic)) continue;
    const of = await workStatus(io, root, config, epic);
    epics.push({ id: epic, status: of.status, judged: judged.has(epic) });
  }
  return { doc, epics };
}

/**
 * The epics under agreement that list a case: a draft on its work branch on
 * origin whose change is open. An epic whose change was closed is abandoned;
 * one whose change was merged is agreed, and read from the default branch.
 */
async function epicsUnderAgreement(
  io: Io,
  root: string,
  config: Config,
  caseId: string,
): Promise<string[]> {
  const prefix = WORK_BRANCH_PREFIX;
  const heads = await git(root, ["ls-remote", "--heads", "origin", `refs/heads/${prefix}*`]);
  const ids = heads
    .split("\n")
    .map((line) => line.split("\t")[1] ?? "")
    .filter((ref) => ref.startsWith(`refs/heads/${prefix}`))
    .map((ref) => ref.slice(`refs/heads/${prefix}`.length))
    .filter(isWorkId);
  if (ids.length === 0) return [];
  try {
    await git(root, [
      "fetch",
      "--quiet",
      "origin",
      `+refs/heads/${prefix}*:refs/remotes/origin/${prefix}*`,
    ]);
  } catch {
    // another fetch holds a ref: the tracking refs it writes are as fresh
  }
  const host = (io.host ?? codeHost)(root);
  const found: string[] = [];
  for (const id of ids.sort()) {
    const branch = workBranchName(id);
    const ref = `refs/remotes/origin/${branch}`;
    if (!(await hasRef(root, ref))) continue;
    const raw = await gitTree(root, ref).read(epicPath(config.paths, id));
    if (raw === undefined) continue;
    const front = EpicFront.safeParse(parseEpic(raw).front);
    if (!front.success || !front.data.cases.includes(caseId)) continue;
    if ((await host.findChange(branch))?.state === "open") found.push(id);
  }
  return found;
}

/**
 * The status of a case: open until an epic lists it — agreed, or under
 * agreement with its change open — or an execution works on it; in progress
 * while one is not done, awaiting resolution when all are, and resolved
 * once closed. Work resolution found not enough, aborted epics, and dropped executions
 * no longer count, so the case is open again. Its Log is read for nothing else
 * than what resolution judged.
 */
export async function caseStatus(
  io: Io,
  root: string,
  config: Config,
  id: string,
): Promise<StatusResult | undefined> {
  const found = await caseEpics(io, root, config, id);
  if (!found) return undefined;
  const { doc, epics } = found;
  id = doc.id;
  const judged = judgedEpics(doc.text);
  const executions = (await executionsFor(io, root, config, id)).map((e) => ({
    id: e.id,
    runbook: e.runbook,
    status: e.status.status,
  }));
  const base = {
    work: { kind: "case", id, component: "" },
    change: null,
    cards: [],
    run: null,
    epics,
    executions,
  };
  if (!doc.open) {
    return {
      ...base,
      status: "resolved",
      turn: "none",
      gate: null,
      next: { kind: "nothing", text: "Resolved." },
    };
  }
  const counted: { id: string; status: StatusResult["status"]; pending?: string[] }[] = [
    ...epics.filter((e) => !e.judged && e.status !== "aborted" && e.status !== "dropped"),
    ...executions.filter((e) => !judged.has(e.id) && e.status !== "dropped"),
  ];
  if (counted.length === 0) {
    return {
      ...base,
      status: "open",
      turn: "none",
      gate: null,
      next: {
        kind: "nothing",
        text: "No epic (agreed or under agreement) or execution works on it; turn it into an epic when you choose.",
        command: `cupola-epic-create ${id}`,
      },
    };
  }
  const running = counted.filter((e) => e.status !== "done" || (e.pending?.length ?? 0) > 0);
  if (running.length > 0) {
    return {
      ...base,
      status: "in-progress",
      turn: "none",
      gate: null,
      next: {
        kind: "nothing",
        text: `It follows its ${executions.length > 0 ? "work" : "epics"}: ${running.map((e) => `${e.id} (${e.status === "done" ? `released; ${e.pending?.join(", ")} not started` : e.status})`).join(", ")}.`,
      },
    };
  }
  return {
    ...base,
    status: "awaiting-resolution",
    turn: "human",
    gate: "resolution",
    next: {
      kind: "gate",
      text: `Its ${executions.length > 0 ? "work is" : "epics are"} done (${counted.map((e) => e.id).join(", ")}); judge whether the problem is gone.`,
      command: `cupola-resolve ${id}`,
    },
  };
}

/**
 * With every document in the hub, a work's documents and code are
 * merged together, the code first. What is left when they are not: the
 * change to act on and what to do, or undefined when nothing is.
 */
async function codeLeft(
  io: Io,
  ws: Workspace,
  branch: string,
  component: string,
  hub: Change | undefined,
): Promise<{ change: Change; text: string } | undefined> {
  if (component === "system" || (hub?.state !== "merged" && hub?.state !== "closed"))
    return undefined;
  const codes = (await codeChanges(io, ws, branch, [component])).flatMap((c) =>
    c.change ? [c.change] : [],
  );
  if (hub.state === "closed") {
    // The code reached main while its documents did not: they have to follow it.
    const merged = codes.find((c) => c.state === "merged");
    return merged
      ? {
          change: hub,
          text: `has its code change merged (${merged.url}), but its documents' change was closed (${hub.url}): reopen and merge it, then run the command.`,
        }
      : undefined;
  }
  const draft = codes.find((c) => c.state === "open" && c.draft);
  if (draft)
    return {
      change: draft,
      text: `is merged; its code change is still a draft (${draft.url}): mark it ready and merge it, then run the command.`,
    };
  const open = codes.find((c) => c.state === "open");
  if (open)
    return {
      change: open,
      text: `is merged; merge its code change too (${open.url}), then run the command.`,
    };
  const closed = codes.find((c) => c.state === "closed");
  if (closed)
    return {
      change: closed,
      text: `is merged, but its code change was closed without merging (${closed.url}): the documents describe code that is not there; reopen and merge it, then run the command.`,
    };
  return undefined;
}

/** The status of any work item: a spec, fix, or catalog spec, or else an epic. */
export async function workStatus(
  io: Io,
  hubRoot: string,
  config: Config,
  id: string,
): Promise<StatusResult> {
  // An execution of a runbook lives in the hub; its status comes from its own record.
  const execution = await executionStatus(io, hubRoot, config, id);
  if (execution) return execution;
  const branch = workBranchName(id);
  // The work lives in its component's repository; epics, cases, and revisions in the hub.
  const ws = await workspace({ ...io, cwd: hubRoot });
  const hub = hubRoot;
  const located = await locateWork(ws, id, { branch });
  const root = located.slug === ws.here.slug ? hubRoot : located.main;
  const rootOf = (component: string) => {
    const slug = ws.repoOf(component);
    return slug === located.slug ? root : ws.checkout(slug).main;
  };
  const { tree, ref } = await workTree(root, branch);
  let doc: Awaited<ReturnType<typeof findSpecDocument>>;
  try {
    doc = await findSpecDocument(tree, config, id, located.slug);
  } catch (error) {
    if (!(error instanceof MissingWorkError)) throw error;
    const epic = await epicStatus(io, hub, config, root === hub ? tree : gitTree(hub, "HEAD"), id);
    if (epic) return epic;
    // Only a document missing from the branch sends us to the current commit.
    const missing = (e: unknown) =>
      e instanceof MissingWorkError
        ? new MissingWorkError(`${e.message}, and no ${epicPath(config.paths, id)}`)
        : e;
    // A merged item whose branch is gone is on origin's default branch, which the main
    // checkout (the human's, never pulled by Cupola) may not have caught up with.
    const trees = ref === "HEAD" ? [] : [gitTree(root, "HEAD")];
    const base = await originDefaultBranch(root);
    if (base) {
      try {
        await git(root, [
          "fetch",
          "--quiet",
          "origin",
          `+refs/heads/${base}:refs/remotes/origin/${base}`,
        ]);
        trees.push(gitTree(root, `refs/remotes/origin/${base}`));
      } catch {
        // origin unreachable: the current commit is all there is
      }
    }
    // A spec of an epic with two or more specs is merged into its epic branch.
    trees.push(...(await epicBranchTrees(root, id)));
    let found: Awaited<ReturnType<typeof findSpecDocument>> | undefined;
    let last: unknown = error;
    for (const t of trees) {
      try {
        found = await findSpecDocument(t, config, id);
        break;
      } catch (e) {
        if (!(e instanceof MissingWorkError)) throw e;
        last = e;
      }
    }
    if (!found) throw missing(last);
    doc = found;
  }
  const raw = await tree.read(`${runDir(id)}/record.json`);
  const record = raw === undefined ? undefined : parseRecord(raw);
  const read = await readCards(tree, id);
  const inEpic = doc.kind === "spec" && doc.epic ? doc.epic : undefined;
  // The epic whose run runs it: a spec's, or a fix spec's its acceptance check added.
  const runBy = (doc.kind === "spec" || doc.kind === "fix-spec") && doc.epic ? doc.epic : undefined;
  const workOf = {
    kind: doc.kind,
    id,
    component: doc.component,
    ...(runBy ? { epic: runBy } : {}),
  };
  const cards = inEpic ? await carriedOut(io, hub, id, inEpic, read) : read;
  const host = (io.host ?? codeHost)(root);
  const change = await host.findChange(branch);

  // The only spec of an epic outside the hub is released with its `system` change:
  // merged alone, it is not done until that one is merged too.
  if (inEpic && change?.state === "merged" && located.slug !== ws.hub.slug) {
    const system = await (io.host ?? codeHost)(hub).findChange(workBranchName(`${inEpic}-system`));
    if (system?.state === "open") {
      return {
        work: workOf,
        change: system,
        cards: [],
        run: null,
        status: "awaiting-acceptance",
        turn: "human",
        gate: "acceptance",
        next: {
          kind: "gate",
          text: `${id} is merged; merge its system change too (${system.url}), then run the command.`,
          command: `cupola-complete ${id}`,
        },
      };
    }
  }
  // With every document in the hub, its code change is merged with it.
  const code =
    ws.config.documents === "hub"
      ? await codeLeft(io, ws, branch, doc.component, change)
      : undefined;
  if (code) {
    return {
      work: workOf,
      change: code.change,
      cards: [],
      run: null,
      status: "awaiting-acceptance",
      turn: "human",
      gate: "acceptance",
      next: {
        kind: "gate",
        text: `${id} ${code.text}`,
        command: `cupola-complete ${id}`,
      },
    };
  }
  const subject = ref === "HEAD" ? "" : await git(root, ["log", "-1", "--format=%s", ref]);
  // Outside the hub, the epic is read from the hub: the spec's branch has no epics.
  const waitsFor = inEpic
    ? await waitingFor(
        rootOf,
        ws.config.paths,
        root === hub ? tree : await hubAgreed(hub),
        inEpic,
        doc.component,
      )
    : [];
  const dropped = inEpic ? await droppedBecause(io, hub, inEpic, doc.component) : undefined;
  const redesign = inEpic ? await redesignToTakeIn(hub, tree, id) : undefined;
  // The run takes an agreed redesign in before anything runs: shown as it will run, from the
  // acceptance tests, not as the record says before it is taken in. A phase running now is shown
  // as it is.
  const retaken = redesign !== undefined && record !== undefined && !record.active;
  const shown = retaken ? structuredClone(record) : record;
  if (retaken && shown) redoFromAcceptance(shown);
  const pending =
    inEpic && change?.state !== "merged" && change?.state !== "closed"
      ? await pendingPlan(io, hub, inEpic, doc.component)
      : undefined;
  const environment = await environmentWait(root, tree, shown, id);
  // Reactions are read at acceptance only (ready, no run going), so that a run in progress costs nothing.
  const gate =
    change?.state === "open" && !change.draft && !record
      ? await gateReactions(root, host, change, tree, id, ws.config)
      : undefined;
  // A change of an epic's spec closed with nothing recording why: not dropped, but the human's.
  const closedByHand =
    runBy &&
    change?.state === "closed" &&
    !endingCard(record, cards) &&
    !(await droppedBecause(io, hub, runBy, doc.component))
      ? runBy
      : undefined;
  const left = change?.state === "merged" && (await untidy(root, branch));
  const derived = deriveStatus({
    work: workOf,
    change,
    ...(change ? { reach: await host.reach(change, id) } : {}),
    record: shown,
    cards,
    ...(gate ? { gate } : {}),
    ...(closedByHand ? { closedByHand } : {}),
    ...(left ? { untidy: true } : {}),
    ...(environment ? { environment } : {}),
    // A finish followed by a redesign is not an interrupted finish: the run starts again.
    finished: subject === `cupola: ${id}: finish` && redesign === undefined,
    ...(doc.epic && waitsFor.length > 0
      ? { waiting: { for: waitsFor, resume: `cupola-epic-run ${doc.epic}` } }
      : {}),
    ...(inEpic && change?.state !== "merged" && dropped ? { dropped } : {}),
    ...(inEpic && redesign && change?.state === "open" && !change.draft && !record
      ? {
          retake: {
            text: `R${redesign} of ${inEpic}, agreed, redesigns it: the epic's run sends its change back and runs it again.`,
            command: `cupola-epic-run ${inEpic}`,
          },
        }
      : {}),
    ...(inEpic && pending
      ? {
          revision: {
            text: `R${pending.revision} of ${inEpic} plans to ${pending.plan} it; it waits until the revision is agreed (its start gate)`,
            epic: inEpic,
            url: (await (io.host ?? codeHost)(hub).findChange(workBranchName(inEpic)))?.url,
          },
        }
      : {}),
  });
  if (retaken && derived.next.kind === "run") {
    return {
      ...derived,
      next: {
        ...derived.next,
        text: `${derived.next.text} R${redesign} of ${inEpic}, agreed, redesigns it: the run takes it in first, so the record still shows the phases before it.`,
      },
    };
  }
  // At acceptance with every document in the hub, its code change is merged first.
  if (derived.gate === "acceptance" && change?.state === "open" && ws.config.documents === "hub") {
    const codes = (await codeChanges(io, ws, branch, [doc.component])).flatMap((c) =>
      c.change?.state === "open" ? [c.change.url] : [],
    );
    if (codes.length > 0)
      return {
        ...derived,
        next: {
          ...derived.next,
          text: `Its code change goes first: ${codes.join(", ")}. ${derived.next.text.replace(/merge it,/, "merge both, the code change first,")}`,
        },
      };
  }
  return derived;
}

/**
 * Why a run whose next phase needs shared e2e environments cannot take them
 * now; undefined when it can, or when no phase needs any.
 */
async function environmentWait(
  root: string,
  tree: Tree,
  record: RunRecord | undefined,
  id: string,
): Promise<string | undefined> {
  if (!record || record.active) return undefined;
  const phase =
    record.phases.find((p) => p.state === "running") ??
    record.phases.find((p) => p.state === "pending" || p.state === "redo");
  if (!phase?.needs?.length) return undefined;
  const ws = await workspace({ out: () => {}, err: () => {}, cwd: root });
  const project = await projectProfile(ws, root, await tree.read(E2E_PROFILE));
  if (!project.profile) return undefined;
  return environmentsInUse(project.rootOf, project.profile, phase.needs, id);
}

/** Trees of the epic branches on origin whose epic a spec named `id` may belong to. */
async function epicBranchTrees(root: string, id: string): Promise<Tree[]> {
  let out: string;
  try {
    out = await git(root, ["ls-remote", "--heads", "origin", "refs/heads/epic/*"]);
  } catch {
    return [];
  }
  const trees: Tree[] = [];
  for (const line of out.split("\n")) {
    const epic = /refs\/heads\/epic\/(\S+)$/.exec(line)?.[1];
    if (!epic || !id.startsWith(`${epic}-`)) continue;
    const ref = `refs/remotes/origin/${epicBranchName(epic)}`;
    await fetchOrKeep(root, `refs/heads/${epicBranchName(epic)}`, ref);
    trees.push(gitTree(root, ref));
  }
  return trees;
}

/**
 * The fix specs an epic's acceptance check added (`<epic>-<component>-fix-<n>`), found by their
 * branches on origin. Merged ones are done and
 * no longer have a branch.
 */
export async function fixSpecsOf(
  root: string,
  config: Config,
  epic: string,
  known: string[],
): Promise<string[]> {
  const ws = await workspace({ out: () => {}, err: () => {}, cwd: root });
  if (ws.slugs.length === 1) return fixSpecsIn(root, config, epic, known);
  const found: string[] = [];
  for (const slug of ws.slugs) {
    let main: string;
    try {
      main = ws.checkout(slug).main;
    } catch {
      continue;
    }
    found.push(...(await fixSpecsIn(main, config, epic, [...known, ...found])));
  }
  return found;
}

async function fixSpecsIn(
  root: string,
  config: Config,
  epic: string,
  known: string[],
): Promise<string[]> {
  let out: string;
  try {
    out = await git(root, ["ls-remote", "--heads", "origin", `refs/heads/cupola/${epic}-*`]);
  } catch {
    return [];
  }
  const found: string[] = [];
  for (const line of out.split("\n")) {
    const id = /refs\/heads\/cupola\/(\S+)$/.exec(line)?.[1];
    if (!id || known.includes(id) || !/-fix-\d+$/.test(id)) continue;
    try {
      // Another epic's name may start the same way: the document says whose it is.
      const doc = await findSpecDocument(
        (await workTree(root, workBranchName(id))).tree,
        config,
        id,
      );
      if (doc.kind === "fix-spec" && doc.epic === epic) found.push(id);
    } catch (error) {
      if (error instanceof MissingWorkError) continue;
      // A broken document named like another epic's fix spec is that epic's to report, not this
      // one's.
      const component = id.slice(epic.length + 1).replace(/-fix-\d+$/, "");
      if (config.components.some((c) => c.name === component)) throw error;
    }
  }
  return found;
}

/**
 * An epic whose specs are all done: *accepting* while its own
 * record on the epic branch runs the acceptance check and opens the release,
 * *awaiting release* once the release change is ready, *done* once it is
 * merged.
 */
async function acceptance(
  io: Io,
  root: string,
  config: Config,
  id: string,
  specs: { component: string; after?: string[] | undefined }[],
  result: (r: Pick<StatusResult, "status" | "turn" | "gate" | "next">) => StatusResult,
): Promise<StatusResult> {
  const branch = epicBranchName(id);
  // With several repositories, one release per repository, merged in order.
  const ws = await workspace({ ...io, cwd: root });
  const each =
    ws.repos.length > 1 ? await releaseChanges(io, ws, id, releasesOf(ws, specs)) : undefined;
  const pendingRelease = each?.find((r) => r.change?.state !== "merged");
  const release = each
    ? ((pendingRelease ?? each.at(-1))?.change ?? null)
    : ((await (io.host ?? codeHost)(root).findChange(branch)) ?? null);
  const releases = each?.map((r) => ({
    repo: r.repo.slug,
    order: r.order,
    of: r.of,
    change: r.change,
  }));
  const withRelease = (r: StatusResult): StatusResult => ({
    ...r,
    change: release,
    ...(releases ? { releases } : {}),
  });
  if (release?.state === "merged") {
    // cupola-complete deletes the epic branch: while it is on origin, complete has not run.
    const complete = `cupola-complete ${id}`;
    const untidied = await git(root, [
      "ls-remote",
      "--heads",
      "origin",
      `refs/heads/${branch}`,
    ]).then(
      (out) => out.trim() !== "",
      () => false,
    );
    return withRelease(
      result({
        status: "done",
        turn: untidied ? "human" : "none",
        gate: null,
        next: untidied
          ? {
              kind: "run",
              text: `Released: \`${complete}\` tidies up and moves on.`,
              command: complete,
            }
          : { kind: "nothing", text: "Released." },
      }),
    );
  }
  const { tree } = await workTree(root, branch);
  const raw = await tree.read(`${runDir(id)}/record.json`);
  const record = raw === undefined ? undefined : parseRecord(raw);
  // A wrong composition stops the check with a card: the human's turn: a decision.
  const cards = await carriedOut(io, root, id, id, await readCards(tree, id));
  const unanswered = cards.filter((c) => !c.answered).map((c) => c.card);
  if (unanswered.length > 0) {
    return {
      ...withRelease(
        result({
          status: "awaiting-decision",
          turn: "human",
          gate: null,
          next: {
            kind: "gate",
            text: `Answer cards ${unanswered.join(", ")} of the acceptance check.`,
            command: `cupola-decide ${id}`,
          },
        }),
      ),
      cards: unanswered,
      ...askOf(cards, unanswered),
    };
  }
  const ending = endingCard(record, cards);
  if (ending) {
    return withRelease(
      result({
        status: "accepting",
        turn: "ai",
        gate: null,
        next: {
          kind: "run",
          text: `Card ${ending.card} chose ${ending.effect}, which is not carried out yet.`,
          command: `cupola-decide ${id}`,
        },
      }),
    );
  }
  if (release?.state === "closed" && !record) {
    return withRelease(
      result({
        status: "in-progress",
        turn: "human",
        gate: null,
        next: {
          kind: "nothing",
          text: `The release change ${release.url} was closed without merging. Reopen it to release the epic, or bring the reason to cupola-intake.`,
        },
      }),
    );
  }
  if (release?.state === "open" && !release.draft && !record) {
    const merged = each?.filter((r) => r.change?.state === "merged").length ?? 0;
    const k = pendingRelease
      ? `${pendingRelease.order} of ${pendingRelease.of} (${pendingRelease.repo.slug})`
      : "";
    const releaseHost = pendingRelease?.host ?? (io.host ?? codeHost)(root);
    const { read, merge } = await releaseHost.reach(release, id, { release: true });
    const reactions = await gateReactions(root, releaseHost, release, tree, id, config);
    return withReactions(
      withRelease(
        result({
          status: "awaiting-release",
          turn: "human",
          gate: "release",
          next: {
            kind: "gate",
            text: `${
              each
                ? `Read "Release" in ${read} and ${merge}, release ${k}${merged > 0 ? `, after the ${merged} merged before it are deployed` : ""}; merge the rest in order, then run the command.`
                : `Read "Release" in ${read} and ${merge} to release the epic, then run the command.`
            } Or comment, or give a No-Go (it revises the epic) on the change or with \`cupola-decide ${id}\`.`,
            command: `cupola-complete ${id}`,
          },
        }),
      ),
      id,
      reactions,
    );
  }
  const active = record?.active;
  const blocked = blockedBy(record);
  if (blocked) {
    return {
      ...withRelease(
        result({
          status: "blocked",
          turn: "human",
          gate: null,
          next: {
            kind: "run",
            text: `The acceptance check is blocked: ${blocked.blocker}. Fix that, then resume it.`,
            command: `cupola-epic-run ${id}`,
          },
        }),
      ),
      blocked,
    };
  }
  const environment = await environmentWait(root, tree, record, id);
  if (environment) {
    return withRelease(
      result({
        status: "accepting",
        turn: "ai",
        gate: null,
        next: {
          kind: "nothing",
          text: `The acceptance check waits: ${environment}. It resumes when that is released.`,
          command: `cupola-epic-run ${id}`,
        },
      }),
    );
  }
  return withRelease(
    result({
      status: "accepting",
      turn: "ai",
      gate: null,
      next: active
        ? {
            kind: "nothing",
            text: `The acceptance check is running (${active.who}, session ${active.session}, ${ago(active.since) ?? `since ${active.since}`}). If that session has ended, take it over with \`cupola-epic-run ${id} --take-over ${active.session}\`.`,
            command: `cupola-epic-run ${id} --take-over ${active.session}`,
          }
        : {
            kind: "run",
            text: "Every spec is done; run the acceptance check across specs and open the release.",
            command: `cupola-epic-run ${id}`,
          },
    }),
  );
}

/**
 * Whether a spec's design is done (a consumer's design waits for
 * its provider's design, not its merge): its tasks are approved in the
 * engine's spec.json, on its branch or wherever it was merged.
 */
export async function specDesignDone(root: string, spec: string): Promise<boolean> {
  const path = `.kiro/specs/${spec}/spec.json`;
  const own = (await workTree(root, workBranchName(spec))).tree;
  // A design that ended with decision cards is settled only once they are answered; cards from
  // later phases do not reopen it.
  const raw = await own.read(`${runDir(spec)}/record.json`);
  if (raw !== undefined) {
    const fromDesign = new Set(
      parseRecord(raw)
        .events.filter((e) => e.phase === "design" && e.what === "card")
        .flatMap((e) => (e.note ?? "").split(",").map((f) => f.trim())),
    );
    const cards = await readCards(own, spec);
    if (cards.some((c) => !c.answered && fromDesign.has(c.file))) return false;
  }
  const trees = [own, ...(await epicBranchTrees(root, spec))];
  for (const t of trees) {
    const raw = await t.read(path);
    if (raw === undefined) continue;
    try {
      const json = JSON.parse(raw) as { approvals?: { tasks?: { approved?: unknown } } };
      if (json.approvals?.tasks?.approved === true) return true;
    } catch {
      // a spec.json being rewritten: not done
    }
  }
  return false;
}

/** The specs whose design a spec of `epic` in `component` still waits for (its `after`). */
export async function waitingFor(
  rootOf: (component: string) => string,
  /** The hub's paths: the epic is read from the hub's tree. */
  paths: Paths,
  tree: Tree,
  epic: string,
  component: string,
): Promise<string[]> {
  const raw = await tree.read(epicPath(paths, epic));
  if (raw === undefined) return [];
  const front = EpicFront.safeParse(parseEpic(raw).front);
  if (!front.success) return [];
  const after = front.data.specs.find((s) => s.component === component)?.after ?? [];
  const waits: string[] = [];
  for (const dep of after) {
    const spec = specName(epic, dep);
    if (!(await specDesignDone(rootOf(dep), spec))) waits.push(spec);
  }
  return waits;
}

/**
 * The session of an epic's run, read from the markers of the runners it has running: the epic's
 * run names its session `cupola-<epic>-<unix seconds>` and each runner `<session>-<component>`.
 * A spec run on its own (`cupola-<spec>-<unix seconds>`) is not the epic's run.
 */
export function epicRunSession(
  epic: string,
  specs: { id: string; active: { session: string } | null }[],
): { session: string; specs: string[] } | undefined {
  const pattern = new RegExp(`^cupola-${epic}-(\\d+)-[a-z0-9]`);
  const runs = specs.flatMap((s) => {
    const started = s.active ? pattern.exec(s.active.session)?.[1] : undefined;
    return started ? [{ spec: s.id, started: Number(started) }] : [];
  });
  if (runs.length === 0) return undefined;
  // Two at once is not expected; the one started last is named.
  const started = Math.max(...runs.map((r) => r.started));
  return {
    session: `cupola-${epic}-${started}`,
    specs: runs.filter((r) => r.started === started).map((r) => r.spec),
  };
}

/**
 * Each spec of an epic with two or more specs, then the fix specs its
 * acceptance check added, with its status and whether the epic's run can
 * start it now.
 */
async function specsOfEpic(
  io: Io,
  root: string,
  config: Config,
  id: string,
  specs: { component: string }[],
): Promise<NonNullable<StatusResult["specs"]>> {
  const each: NonNullable<StatusResult["specs"]> = [];
  const named = specNamesOf(id, specs);
  const names = named.map((s) => s.name);
  const fixes = await fixSpecsOf(root, config, id, names);
  const all = [...names, ...fixes];
  // Each spec's status needs calls to its repository's origin and code host: the repositories
  // are asked at once, and within one repository one spec after another (its refs are shared).
  const repoOf = new Map(resolveComponents(config).map((c) => [c.name, c.repo.toLowerCase()]));
  const componentOf = (spec: string, i: number) =>
    named[i]?.component ?? spec.slice(id.length + 1).replace(/-fix-\d+$/, "");
  const lanes = new Map<string, Promise<unknown>>();
  const statuses = all.map((spec, i) => {
    const lane = repoOf.get(componentOf(spec, i)) ?? "";
    const run = (lanes.get(lane) ?? Promise.resolve()).then(() =>
      workStatus(io, root, config, spec),
    );
    lanes.set(
      lane,
      run.catch(() => undefined),
    );
    return run.then(
      (of) => ({ of }),
      (error: unknown) => ({ error }),
    );
  });
  for (const [i, spec] of all.entries()) {
    try {
      const got = await statuses[i];
      if (!got) throw new Error(`no status for ${spec}`);
      if ("error" in got) throw got.error;
      const of = got.of;
      const active = of.run?.active
        ? { id: of.run.active.id, session: of.run.active.session }
        : null;
      // An agreed revision the epic's run takes in before the spec runs: a dropped spec's change
      // still open is closed; a redesigned spec's change at acceptance goes back to draft (its status
      // then sends it to the epic's run instead of its own).
      const takeIn =
        of.status === "dropped" && of.change?.state === "open"
          ? ("close" as const)
          : of.status === "ai-working" &&
              of.change?.state === "open" &&
              !of.change.draft &&
              of.next.command === `cupola-epic-run ${id}`
            ? ("draft" as const)
            : undefined;
      each.push({
        id: spec,
        status: of.status,
        gate: of.gate,
        active,
        // A blocked spec waits for a human to fix what stopped it.
        movable: of.status === "ai-working" && active === null && !takeIn,
        ...(takeIn ? { takeIn } : {}),
        ...(of.blocked ? { blocked: of.blocked } : {}),
      });
    } catch (error) {
      if (!(error instanceof MissingWorkError)) throw error;
      const component = named[i]?.component ?? "";
      // Not created: a dropped one never is; a follow-up waits for the earlier spec of its
      // component.
      const dropped = await droppedBecause(io, root, id, component);
      // Nor is one a revision under agreement is about to change.
      const pending = dropped ? undefined : await pendingPlan(io, root, id, component);
      const earlier = named
        .slice(0, i)
        .filter((s) => s.component === component)
        .at(-1);
      const before = earlier ? each.find((e) => e.id === earlier.name) : undefined;
      const ready = !before || before.status === "done" || before.status === "dropped";
      each.push({
        id: spec,
        status: dropped ? "dropped" : "not-created",
        gate: null,
        active: null,
        movable: !dropped && !pending && ready,
      });
    }
  }
  return each;
}

/**
 * The status of an epic, and, once it is agreed, the cards it was merged with
 * still open. Merging with cards open stops nothing: the runs take each as
 * settled on its recommendation, and the status keeps listing them so they are
 * not forgotten — information only, with no effect on status, turn, or next.
 */
async function epicStatus(
  io: Io,
  root: string,
  config: Config,
  tree: Tree,
  id: string,
): Promise<StatusResult | undefined> {
  const r = await epicStatusOf(io, root, config, tree, id);
  if (!r || r.gate === "start" || r.status === "draft" || r.status === "aborted") return r;
  const unanswered = await neverAnswered(root, config, id);
  return unanswered.length > 0 ? { ...r, unanswered } : r;
}

/** An agreed epic's cards never answered, as merged (origin's default branch, or this commit). */
async function neverAnswered(
  root: string,
  config: Config,
  id: string,
): Promise<NonNullable<StatusResult["unanswered"]>> {
  try {
    const cards = await readCardsIn(await hubAgreed(root), epicCardsDir(config.paths, id));
    return cards
      .filter((c) => !c.answered)
      .map((c) => ({ card: c.card, recommended: c.recommended ?? null, ask: c.ask ?? [] }));
  } catch {
    // A card that cannot be read leaves out what is only information.
    return [];
  }
}

/**
 * The status of an epic: awaiting start while its `epic`
 * change is open; once merged, an epic with one spec takes its spec's
 * statuses, and the run that creates the spec is `cupola-epic-run`.
 */
async function epicStatusOf(
  io: Io,
  root: string,
  config: Config,
  tree: Tree,
  id: string,
): Promise<StatusResult | undefined> {
  const path = epicPath(config.paths, id);
  const base = await originDefaultBranch(root);
  let agreed: string | undefined;
  if (base) {
    try {
      await git(root, [
        "fetch",
        "--quiet",
        "origin",
        `+refs/heads/${base}:refs/remotes/origin/${base}`,
      ]);
      agreed = await gitTree(root, `refs/remotes/origin/${base}`).read(path);
    } catch {
      agreed = undefined;
    }
  }
  const draft = agreed ?? (await tree.read(path)) ?? (await gitTree(root, "HEAD").read(path));
  if (draft === undefined) return undefined;
  const front = EpicFront.safeParse(parseEpic(draft).front);
  if (!front.success)
    throw new Error(`${path}: its front matter is not an epic's (cupola check says why)`);
  const specs = front.data.specs;
  const procedures = front.data.procedures.map((r) => r.runbook);
  // After the start gate, the instruction that moves the epic: its specs' run, or the executions of its
  // procedures, which cupola-complete creates.
  const start = specs.length > 0 ? `cupola-epic-run ${id}` : `cupola-complete ${id}`;
  const work = {
    kind: "epic",
    id,
    component:
      specs.length === 1 ? (specs[0]?.component ?? "") : specs.map((s) => s.component).join(", "),
  };
  const change = (await (io.host ?? codeHost)(root).findChange(workBranchName(id))) ?? null;
  const result = (r: Pick<StatusResult, "status" | "turn" | "gate" | "next">): StatusResult => ({
    work,
    change,
    cards: [],
    run: null,
    ...r,
  });
  // An open epic change — the first one, or a revision of an agreed epic — is the start gate.
  if (change?.state === "open") {
    const host = (io.host ?? codeHost)(root);
    const reactions = await gateReactions(root, host, change, tree, id, config);
    const g1 = (r: StatusResult) => withReactions(r, id, reactions);
    // Its cards are on its branch: those still open are what the start gate has to settle first.
    const all = await readCardsIn(tree, epicCardsDir(config.paths, id));
    const open = all.filter((c) => !c.answered).map((c) => c.card);
    const skill = agreed === undefined ? "cupola-epic-create" : "cupola-epic-revise";
    if (open.length > 0) {
      return g1({
        ...result({
          status: "awaiting-start",
          turn: "human",
          gate: "start",
          next: {
            kind: "gate",
            text: `Answer cards ${open.join(", ")} with cupola-decide ${id}, which has ${skill} reflect them in the epic (${change.url}); merge the change once no card is open.`,
            command: start,
          },
        }),
        cards: open,
        ...askOf(all, open),
      });
    }
    if (agreed === undefined) {
      return g1(
        result({
          status: "awaiting-start",
          turn: "human",
          gate: "start",
          next: {
            kind: "gate",
            text: `Read the epic and merge its change to agree (${change.url}); to change it, comment, ask for a try, or give a No-Go on the change or with cupola-decide ${id}.`,
            command: start,
          },
        }),
      );
    }
    // A revision of a running epic: the start gate again, while the specs it leaves alone go on.
    const running = specs.length >= 2 ? await specsOfEpic(io, root, config, id, specs) : undefined;
    return g1({
      ...result({
        status: "awaiting-start",
        turn: "human",
        gate: "start",
        next: {
          kind: "gate",
          text: `Read the revision and merge its change to agree (${change.url}); to change it, comment, ask for a try, or give a No-Go on the change or with cupola-decide ${id}. Specs it leaves alone go on with the command.`,
          command: start,
        },
      }),
      ...(running ? { specs: running } : {}),
    });
  }
  // A merged change is agreement even when origin's default branch could not be read.
  if (agreed === undefined && change?.state !== "merged") {
    if (change?.state === "closed") {
      return result({
        status: "aborted",
        turn: "none",
        gate: null,
        next: { kind: "nothing", text: "Aborted." },
      });
    }
    // Written on its branch, but the dialogue has not opened its change yet.
    return result({
      status: "draft",
      turn: "human",
      gate: null,
      next: {
        kind: "run",
        text: "The epic is a draft whose change is not open yet; finish the dialogue.",
        command: `cupola-epic-create ${id}`,
      },
    });
  }
  // Aborted after its start: recorded on its cases, where its status comes from.
  const tracker = await trackerOf(io);
  for (const c of front.data.cases) {
    const shown = await tracker.show(c);
    if (shown && recordsAbort(shown.text, id)) {
      return result({
        status: "aborted",
        turn: "none",
        gate: null,
        next: { kind: "nothing", text: "Aborted." },
      });
    }
  }
  // Released, or with no specs agreed: cupola-complete tidies up and creates one execution per
  // procedure, the last thing it does; the epic is operating until every execution is done.
  const afterRelease = async (released: StatusResult): Promise<StatusResult> => {
    if (procedures.length === 0) return released;
    const found = await executionsFor(io, root, config, id, procedures);
    const each = procedures.map((runbook) => {
      const live = found.filter((e) => e.runbook === runbook && e.status.status !== "dropped");
      return { runbook, of: live.at(-1) };
    });
    const executions = each.map((e) => ({
      id: e.of?.id ?? null,
      runbook: e.runbook,
      status: e.of?.status.status ?? ("not-created" as const),
    }));
    const missing = each.filter((e) => !e.of).map((e) => e.runbook);
    if (released.next.command?.startsWith("cupola-complete ")) return { ...released, executions };
    if (missing.length > 0) {
      const complete = `cupola-complete ${id}`;
      return {
        ...released,
        status: "done",
        turn: "human",
        gate: null,
        executions,
        next: {
          kind: "run",
          text: `${specs.length > 0 ? "Released" : "Agreed"}: \`${complete}\` tidies up and creates the executions of ${missing.join(", ")}.`,
          command: complete,
        },
      };
    }
    const current = each.find((e) => e.of && e.of.status.status !== "done");
    if (!current?.of) return { ...released, executions };
    const of = current.of.status;
    return {
      ...released,
      status: "operating",
      turn: of.turn,
      gate: of.gate,
      executions,
      next: { ...of.next, text: `${current.of.id} (${of.status}): ${of.next.text}` },
    };
  };
  if (specs.length === 0) {
    return afterRelease(
      result({
        status: "done",
        turn: "none",
        gate: null,
        next: { kind: "nothing", text: "Done." },
      }),
    );
  }
  // Agreed. An epic with one spec takes its spec's statuses, once the spec exists.
  const only = specs.length === 1 ? specs[0] : undefined;
  if (only) {
    const spec = specName(id, only.component);
    // Released: the spec's change is merged, and its branch may be gone.
    // The spec's change is in its component's repository.
    const ws = await workspace({ ...io, cwd: root });
    const slug = ws.repoOf(only.component);
    const specRoot = slug === ws.here.slug ? root : ws.checkout(slug).main;
    const specChange = await (io.host ?? codeHost)(specRoot).findChange(workBranchName(spec));
    // Outside the hub, its system catalog entries came in a `system` change merged with it.
    const system =
      specChange?.state === "merged" && slug !== ws.hub.slug
        ? await (io.host ?? codeHost)(root).findChange(workBranchName(`${id}-system`))
        : undefined;
    if (system?.state === "open") {
      return {
        work,
        spec,
        change: system,
        cards: [],
        run: null,
        status: "awaiting-acceptance",
        turn: "human",
        gate: "acceptance",
        next: {
          kind: "gate",
          text: `${spec} is merged; merge its system change too (${system.url}), then run the command.`,
          command: `cupola-complete ${spec}`,
        },
      };
    }
    const code =
      ws.config.documents === "hub"
        ? await codeLeft(io, ws, workBranchName(spec), only.component, specChange ?? undefined)
        : undefined;
    if (code) {
      return {
        work,
        spec,
        change: code.change,
        cards: [],
        run: null,
        status: "awaiting-acceptance",
        turn: "human",
        gate: "acceptance",
        next: {
          kind: "gate",
          text: `${spec} ${code.text}`,
          command: `cupola-complete ${spec}`,
        },
      };
    }
    if (specChange?.state === "merged") {
      // Merging it released the epic; `cupola-complete <spec>` tidies up and moves the cases on.
      if (await untidy(ws.config.documents === "hub" ? root : specRoot, workBranchName(spec))) {
        const complete = `cupola-complete ${spec}`;
        return afterRelease({
          work,
          spec,
          change: specChange,
          cards: [],
          run: null,
          status: "done",
          turn: "human",
          gate: null,
          next: {
            kind: "run",
            text: `Merged: \`${complete}\` tidies up and moves on.`,
            command: complete,
          },
        });
      }
      return afterRelease({
        work,
        spec,
        change: specChange,
        cards: [],
        run: null,
        status: "done",
        turn: "none",
        gate: null,
        next: { kind: "nothing", text: "Done." },
      });
    }
    try {
      const of = await workStatus(io, root, config, spec);
      return { ...of, work, spec };
    } catch (error) {
      if (!(error instanceof MissingWorkError)) throw error;
    }
  }
  if (!only) {
    // Two or more specs: in progress, per spec.
    const each = await specsOfEpic(io, root, config, id, specs);
    const movable = each.filter((s) => s.movable);
    const gates = each.filter((s) => s.gate).map((s) => `${s.id} at ${s.gate}`);
    // A blocked spec is the human's to fix, as a gate is theirs to judge.
    const blocked = each
      .filter((s) => s.status === "blocked")
      .map((s) => `${s.id} blocked (${s.blocked?.blocker ?? "no reason was given"})`);
    const yours = [...gates, ...blocked];
    const running = each.filter((s) => s.active);
    const finished = each.every((s) => s.status === "done" || s.status === "dropped");
    if (finished) {
      const accepted = await acceptance(io, root, config, id, specs, result);
      return {
        ...(accepted.status === "done" ? await afterRelease(accepted) : accepted),
        specs: each,
      };
    }
    let next: StatusResult["next"];
    let turn: StatusResult["turn"];
    // A revision to take in is the epic's run's work, as a spec to start is.
    const takeIn = each.filter((s) => s.takeIn);
    if (movable.length > 0 || takeIn.length > 0) {
      const work = [
        ...takeIn.map((s) => `${s.takeIn} the change of ${s.id}`),
        ...(movable.length > 0 ? [`run ${movable.map((s) => s.id).join(", ")}`] : []),
      ].join(", then ");
      turn = "ai";
      next = {
        kind: "run",
        text: `${work.charAt(0).toUpperCase()}${work.slice(1)}${yours.length > 0 ? `; waiting for you: ${yours.join(", ")}` : ""}.`,
        command: `cupola-epic-run ${id}`,
      };
    } else if (gates.length === 0 && blocked.length > 0) {
      turn = "human";
      next = {
        kind: "run",
        text: `Waiting for you: ${blocked.join(", ")}. Fix that, then resume the epic's run.`,
        command: `cupola-epic-run ${id}`,
      };
    } else if (gates.length > 0) {
      turn = "human";
      next = {
        kind: "gate",
        text: `Waiting for you: ${yours.join(", ")}; see each spec's status.`,
      };
    } else if (running.length > 0) {
      turn = "ai";
      // The epic's run's session takes over all its runners at once; a spec run by hand, its own.
      const ran = epicRunSession(id, running);
      const sessions = ran
        ? [ran.session]
        : [...new Set(running.map((s) => s.active?.session ?? ""))].filter(Boolean);
      const takeOver = sessions.map((s) => `\`cupola-epic-run ${id} --take-over ${s}\``);
      next = {
        kind: "nothing",
        text: `Running: ${running.map((s) => `${s.id} (session ${s.active?.session})`).join(", ")}. If that session has ended, take it over with ${takeOver.join(" or ")}.`,
      };
    } else if (each.some((s) => s.status === "waiting")) {
      turn = "ai";
      next = {
        kind: "nothing",
        text: "Its specs wait: for other specs' designs, or for a shared e2e environment; they move once that is done or released.",
        command: `cupola-epic-run ${id}`,
      };
    } else {
      turn = "none";
      next = {
        kind: "nothing",
        text: `Nothing can move: ${each.map((s) => `${s.id} (${s.status})`).join(", ")}.`,
      };
    }
    const session = epicRunSession(id, running);
    return {
      ...result({ status: "in-progress", turn, gate: null, next }),
      specs: each,
      ...(session ? { running: session } : {}),
    };
  }
  // Only an epic with one spec gets here (two or more return above): its spec is not created yet.
  return result({
    status: "ai-working",
    turn: "ai",
    gate: null,
    next: {
      kind: "run",
      text: "Agreed; create its spec and run it.",
      command: `cupola-epic-run ${id}`,
    },
  });
}

const LABELS: Record<StatusResult["status"], string> = {
  accepting: "accepting",
  "awaiting-release": "awaiting release",
  waiting: "waiting",
  open: "open",
  "awaiting-resolution": "awaiting resolution",
  resolved: "resolved",
  "awaiting-start": "awaiting start",
  "in-progress": "in progress",
  draft: "draft",
  aborted: "aborted",
  "ai-working": "AI working",
  blocked: "blocked",
  "awaiting-decision": "awaiting decision",
  "awaiting-acceptance": "awaiting acceptance",
  operating: "operating",
  done: "done",
  dropped: "dropped",
};

export function describe(r: StatusResult): string {
  const whose =
    r.turn === "human"
      ? r.gate
        ? `your turn, at the ${r.gate} gate`
        : "your turn"
      : r.turn === "ai"
        ? "the AI's turn"
        : "nobody's turn";
  const lines = [
    `${r.work.kind} ${r.work.id}${r.work.component ? ` (${r.work.component})` : ""}: ${LABELS[r.status]} — ${whose}`,
  ];
  if (r.spec) lines.push(`  spec: ${r.spec}`);
  for (const e of r.epics ?? [])
    lines.push(
      `  epic: ${e.id} (${LABELS[e.status]}${e.judged ? ", judged not enough at resolution" : ""})`,
    );
  if (r.execution)
    lines.push(
      `  execution of ${r.execution.runbook} for ${r.execution.for}: ${r.execution.stopped ? `stopped at ${r.execution.stopped}` : r.execution.done.length > 0 ? `done ${r.execution.done.join(", ")}` : "no step done"}${r.execution.result ? `, ${r.execution.result}` : ""}`,
    );
  for (const e of r.executions ?? [])
    lines.push(
      `  execution: ${e.id ?? `${e.runbook} (not created)`}${e.id ? ` (${e.status === "not-created" ? "not created" : LABELS[e.status]})` : ""}`,
    );
  if (r.change) lines.push(`  change: ${r.change.url}${r.change.draft ? " (draft)" : ""}`);
  for (const a of r.ask ?? []) lines.push(`  card ${a.card}: ask ${a.ask.join(", ")}`);
  if (r.unanswered?.length)
    lines.push(
      `  never answered (taken as recommended): ${r.unanswered
        .map(
          (u) =>
            `card ${u.card}${u.recommended ? ` → ${u.recommended}` : ""}${u.ask.length > 0 ? ` (ask ${u.ask.join(", ")})` : ""}`,
        )
        .join(", ")}`,
    );
  for (const p of r.reactions ?? [])
    lines.push(`  reaction not processed: ${p.kind} ${p.id} by ${p.who} (${p.at})`);
  if (r.tries?.length) lines.push(`  tries: ${r.tries.map((n) => `try-${n}`).join(", ")}`);
  if (r.unread) lines.push(`  reactions not read: ${r.unread}`);
  if (r.run?.phase)
    lines.push(`  phase: ${r.run.phase}${r.run.active ? ` (running, ${r.run.active.who})` : ""}`);
  lines.push(`  next: ${r.next.text}${r.next.command ? ` → ${r.next.command}` : ""}`);
  return lines.join("\n");
}

/** The hub's agreed epics: origin's default branch, or this commit when it cannot be read. */
async function hubAgreed(hub: string): Promise<Tree> {
  const base = await originDefaultBranch(hub);
  return base ? gitTree(hub, `refs/remotes/origin/${base}`) : gitTree(hub, "HEAD");
}

/**
 * The reactions of a work at its gate: those on its open change that people
 * the configuration trusts gave, and those given in a session (its files on
 * `tree`); the ones not processed yet, the tries built, and why the change's
 * could not be read, if they could not — then none of them is processed, and
 * the status says so rather than showing none.
 */
export async function gateReactions(
  root: string,
  host: CodeHost,
  change: Change | null | undefined,
  tree: Tree,
  id: string,
  config: Config,
): Promise<GateReactions> {
  const fromHost =
    change?.state === "open" ? await hostReactions(host, change, config) : { reactions: [] };
  const all = [...fromHost.reactions, ...(await sessionReactions(tree, id))].sort((a, b) =>
    a.at.localeCompare(b.at),
  );
  return {
    reactions: pendingOf(all),
    tries: await triesOf(root, id),
    ...(fromHost.unread ? { unread: fromHost.unread } : {}),
  };
}

/**
 * Whether a merged work's own worktree is still here: `cupola-complete` removes
 * it last, so one left means it has not run. The main checkout is not the work's,
 * even with the branch checked out there.
 */
export async function untidy(cwd: string, branch: string): Promise<boolean> {
  try {
    await git(cwd, ["worktree", "prune"]);
    const blocks = (await git(cwd, ["worktree", "list", "--porcelain"])).split("\n\n").slice(1);
    return blocks.some((b) => b.split("\n").includes(`branch refs/heads/${branch}`));
  } catch {
    return false;
  }
}

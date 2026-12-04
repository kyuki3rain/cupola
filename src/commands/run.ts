import { existsSync } from "node:fs";
import { readdir, readFile, rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { mountWork } from "../code.js";
import { type Config, epicPath, loadConfig, resolveComponents } from "../config.js";
import { today } from "../day.js";
import { E2E_PROFILE, type Profile } from "../e2e.js";
import { projectProfile } from "../e2e-project.js";
import { specPath } from "../engine/cc-sdd.js";
import { parseFrontMatter } from "../frontmatter.js";
import {
  behindOrigin,
  commitPaths,
  git,
  gitUserEmail,
  head,
  originDefaultBranch,
  pushBranch,
  workBranch,
} from "../git.js";
import { codeHost } from "../host/index.js";
import type { Io } from "../io.js";
import { phaseDef } from "../method/v1.js";
import {
  createFromNoGos,
  createRecord,
  endingCard,
  next,
  parseOutcome,
  parseRecord,
  pendingNoGos,
  type Record,
  RecordError,
  type Runner,
  recordOutcome,
  redoFromAcceptance,
  serializeRecord,
} from "../record.js";
import { releaseBody, releasesOf } from "../release.js";
import { assertInsideRepository, writeInside } from "../safe-write.js";
import { epicBranchName, epicFront, newBlock, readBlock, reassertBlock } from "../spec.js";
import { runTemplates } from "../templates.js";
import { type CaseSummary, fromDraft, parseCase } from "../tracker/tracker.js";
import { fsTree, gitTree, type Tree } from "../tree.js";
import { version } from "../version.js";
import {
  findSpecDocument,
  readCards,
  runDir,
  runsOn,
  type SpecDocument,
  workBranchName,
} from "../work.js";
import { type Workspace, workspace } from "../workspace.js";
import { codeBody, openCodeChanges, readBody } from "./change.js";
import { claimEnvironments, releaseEnvironments, unknownNeeds } from "./locks.js";
import {
  agreedEpicText,
  carriedOut,
  droppedBecause,
  pendingPlan,
  redesignToTakeIn,
  revisionsToApply,
  snapshotEpic,
} from "./revision.js";
import { waitingFor } from "./status.js";
import { trackerOf } from "./work.js";
import { worktree } from "./worktree.js";

export interface RunOptions {
  json: boolean;
  bodyFile?: string | undefined;
  session?: string | undefined;
  takeOver?: string | undefined;
  outcome?: string | undefined;
}

interface Context {
  root: string;
  /** Where the hub's agreed epics, epic changes, and cases are read: this checkout in the hub. */
  hub: string;
  ws: Workspace;
  branch: string;
  dir: string;
  file: string;
  runner: Runner;
}

async function context(io: Io, id: string, opts: RunOptions): Promise<Context> {
  const session = opts.session ?? io.env?.CUPOLA_SESSION;
  if (!session) {
    throw new Error("name the session that runs this: --session <id> (or CUPOLA_SESSION)");
  }
  const ws = await workspace(io);
  const root = ws.root;
  const hub = ws.here.isHub ? root : ws.hub.main;
  const branch = await workBranch(root);
  if (!runsOn(branch, id)) {
    throw new Error(`${id} runs on ${workBranchName(id)}, but this checkout is on ${branch}`);
  }
  const dir = runDir(id);
  const runner: Runner = {
    who: await gitUserEmail(root),
    session,
    cli: version(),
    now: (io.now?.() ?? new Date()).toISOString(),
    ...(opts.takeOver ? { takeOver: opts.takeOver } : {}),
  };
  return { root, hub, ws, branch, dir, file: join(dir, "record.json"), runner };
}

/**
 * Reads the local record, refusing while origin's branch has commits this
 * checkout lacks: writing on top would lose another person's progress.
 */
async function load(ctx: Context): Promise<Record | undefined> {
  if (await behindOrigin(ctx.root, ctx.branch)) {
    throw new RecordError(
      `origin has commits on ${ctx.branch} that are not here; pull origin ${ctx.branch} first`,
    );
  }
  const path = join(ctx.root, ctx.file);
  return existsSync(path) ? parseRecord(await readFile(path, "utf8")) : undefined;
}

async function save(
  ctx: Context,
  record: Record,
  message: string,
  afterWrite?: () => Promise<string[] | undefined>,
): Promise<void> {
  await writeInside(ctx.root, ctx.file, serializeRecord(record));
  const more = (await afterWrite?.()) ?? [];
  await commitPaths(ctx.root, ctx.branch, [ctx.dir, ...more], message);
}

/** The agreed epic of a full spec, as on the spec's branch. */
async function epicOf(ctx: Context, epicId: string) {
  const path = epicPath(ctx.ws.config.paths, epicId);
  const raw = await fsTree(ctx.root).read(path);
  if (raw === undefined) throw new Error(`${path} is not on ${ctx.branch}`);
  return { path, ...epicFront(path, raw) };
}

/**
 * Cupola's block for a full spec's spec.json when a phase's engine skill
 * dropped or changed it: the file and its new text, or
 * undefined when the block is intact. Read before anything is written, so
 * that a spec.json the phase broke stops the record unchanged.
 */
async function reassert(
  ctx: Context,
  record: Record,
): Promise<{ file: string; text: string } | undefined> {
  const { work } = record;
  if (work.kind !== "spec" || !work.epic) return undefined;
  const file = join(specPath(work.id), "spec.json");
  const raw = await fsTree(ctx.root).read(file);
  if (raw === undefined) {
    throw new Error(`${file} is missing; restore it from git before recording the outcome`);
  }
  const { epic } = await epicOf(ctx, work.epic);
  const expected = { ...newBlock(work.epic, epic, work.component), method: record.method };
  let text: string | undefined;
  try {
    text = reassertBlock(file, raw, expected);
  } catch (error) {
    throw new Error(`${(error as Error).message}; repair it before recording the outcome`);
  }
  return text === undefined ? undefined : { file, text };
}

/** The record as it was just before the work's last finish removed it, if it was finished. */
async function finishedRecord(ctx: Context, id: string): Promise<Record | undefined> {
  const sha = await git(ctx.root, [
    "log",
    "-1",
    "--format=%H",
    "--fixed-strings",
    `--grep=cupola: ${id}: finish`,
  ]);
  if (sha === "") return undefined;
  const raw = await gitTree(ctx.root, `${sha}^`).read(ctx.file);
  return raw === undefined ? undefined : parseRecord(raw);
}

/**
 * The document of the work this checkout runs: a spec's, fix's, or catalog
 * spec's — or, on an epic branch, the epic's own (mode `epic`).
 */
async function workDocument(ctx: Context, config: Config, id: string): Promise<SpecDocument> {
  if (ctx.branch === epicBranchName(id)) {
    const path = epicPath(config.paths, id);
    const raw = await fsTree(ctx.root).read(path);
    if (raw === undefined) throw new Error(`${path} is not on ${ctx.branch}`);
    epicFront(path, raw);
    return { kind: "epic", id, component: "system", epic: id, path };
  }
  return findSpecDocument(fsTree(ctx.root), config, id, ctx.ws.here.slug);
}

/**
 * Takes the agreed revisions a spec has not taken in yet: the
 * agreed epic and the spec's block are brought up to date, `redesign` sends
 * the run back to its design, and `drop` stops it — the epic's run closes its
 * change. Changes `record` in place; returns the files it rewrote.
 */
async function takeInRevisions(
  ctx: Context,
  id: string,
  record: Record,
): Promise<{ files: { path: string; text: string }[]; stop?: string }> {
  const file = join(specPath(id), "spec.json");
  const raw = await fsTree(ctx.root).read(file);
  const block = raw === undefined ? undefined : readBlock(file, raw);
  if (raw === undefined || !block) return { files: [] };
  const todo = await revisionsToApply(ctx.hub, block);
  if (todo.length === 0) return { files: [] };
  const dropped = todo.find((t) => t.plan === "drop");
  if (dropped) {
    return { files: [], stop: `R${dropped.revision} drops it; the epic's run closes its change` };
  }
  const epicFile = epicPath(ctx.ws.config.paths, block.epic);
  const agreed = await agreedEpicText(ctx.hub, block.epic);
  if (agreed === undefined) {
    throw new Error(`cannot read the agreed ${epicFile} from origin to take its revisions in`);
  }
  const { epic } = epicFront(epicFile, agreed);
  const redesign = todo.find((t) => t.plan === "redesign");
  if (redesign) redoFromAcceptance(record);
  record.events.push({
    at: ctx.runner.now,
    phase: redesign
      ? "acceptance"
      : (record.phases.find((p) => p.state !== "done")?.name ?? "acceptance"),
    what: "revised",
    note: todo.map((t) => `R${t.revision}: ${t.plan}`).join(", "),
  });
  // A spec that continues keeps the contract revisions it implements; a redesigned one takes the
  // new.
  const fresh = newBlock(block.epic, epic, block.component);
  const updated = {
    ...fresh,
    method: block.method,
    contracts: redesign ? fresh.contracts : block.contracts,
  };
  const json = JSON.parse(raw) as { [key: string]: unknown };
  return {
    files: [
      { path: file, text: `${JSON.stringify({ ...json, cupola: updated }, null, 2)}\n` },
      { path: epicFile, text: agreed },
    ],
  };
}

/** `cupola run next <work>`: the next phase and what it is given, or where the run stops. */
export async function runNext(io: Io, id: string, opts: RunOptions): Promise<number> {
  const ctx = await context(io, id, opts);
  const config = await loadConfig(ctx.root);
  const doc = await workDocument(ctx, config, id);
  const inEpic = doc.kind === "spec" && doc.epic ? doc.epic : undefined;
  if (inEpic) await snapshotEpic(ctx.ws, ctx.root, inEpic);
  const read = await readCards(fsTree(ctx.root), id);
  // A revise-epic answer a revision carried out no longer ends the run.
  // The epic's own run too: a revision may carry out a card of its acceptance check.
  const cardsOf = inEpic ?? (doc.kind === "epic" ? id : undefined);
  const cards = cardsOf ? await carriedOut(io, ctx.hub, id, cardsOf, read) : read;

  // A spec its epic no longer runs: dropped by an agreed revision, or the epic aborted.
  const dropped = inEpic ? await droppedBecause(io, ctx.hub, inEpic, doc.component) : undefined;
  if (dropped) {
    const result = { spec: id, stopped: "blocked", note: `${dropped}; it does not run` };
    io.out(opts.json ? JSON.stringify(result) : `${id}: stopped at blocked — ${result.note}`);
    return 0;
  }
  const loaded = await load(ctx);
  const epic =
    (doc.kind === "spec" || doc.kind === "epic") && doc.epic
      ? await epicOf(ctx, doc.epic)
      : undefined;
  const work = {
    kind: doc.kind,
    id,
    epic: doc.epic,
    component: doc.component,
    // An epic with one spec runs its acceptance check in that spec's run.
    onlySpecOfEpic: epic ? epic.front.specs.length === 1 : false,
  };
  // A No-Go a gate processed is a card: the run goes back to the phase it names.
  const noGos = pendingNoGos(loaded, cards);
  let toDraft: (() => Promise<void>) | undefined;
  if (!loaded && noGos.length > 0) {
    const host = (io.host ?? codeHost)(ctx.root);
    const change = await host.findChange(ctx.branch);
    // Back to draft once the record exists, so that a failure leaves the change at its gate.
    if (change?.state === "open" && !change.draft) toDraft = () => host.markDraft(change.number);
  }
  // A No-Go starts a new record, with a new lineage, even over a finished one; the
  // record the finish removed still says what is owed and which phases were skipped.
  const finished = !loaded && noGos.length > 0 ? await finishedRecord(ctx, id) : undefined;
  const record =
    noGos.length > 0
      ? createFromNoGos(
          work,
          config.review.max_rounds,
          noGos,
          ctx.runner.now,
          loaded ?? finished,
          !loaded && finished !== undefined,
        )
      : (loaded ?? createRecord(work, config.review.max_rounds));
  const created = record !== loaded;
  if (toDraft) await toDraft();
  if (!loaded && noGos.length === 0) {
    // Without a record, a ready or finished change means the run already reached its gate.
    const change = await (io.host ?? codeHost)(ctx.root).findChange(ctx.branch);
    if (change && (change.state !== "open" || !change.draft)) {
      const gate = ctx.branch === epicBranchName(id) ? "awaiting release" : "awaiting acceptance";
      const where = change.state === "open" ? gate : change.state;
      throw new Error(
        `${id} is ${where} at ${change.url}; there is nothing to run (see \`cupola status ${id}\`)`,
      );
    }
    // A finish followed by an agreed revision that redesigns it is not an interrupted finish: the
    // run starts again, still owing what the finished run left outside the repository.
    const redesign = inEpic ? await redesignToTakeIn(ctx.hub, fsTree(ctx.root), id) : undefined;
    if (redesign !== undefined) {
      const before = await finishedRecord(ctx, id);
      if (before) record.outside = before.outside.filter((o) => o.cleanup !== "done");
    }
    if (
      redesign === undefined &&
      (await git(ctx.root, ["log", "-1", "--format=%s"])) === `cupola: ${id}: finish`
    ) {
      const result = {
        spec: id,
        stopped: ctx.branch === epicBranchName(id) ? "release" : "acceptance",
        resume: "finish",
        note: `the finish was interrupted; run \`cupola run finish ${id}\` again (the description is already written)`,
      };
      io.out(opts.json ? JSON.stringify(result) : `${id}: ${result.note}`);
      return 0;
    }
  }

  // An agreed revision of the epic is taken in before anything runs.
  const revised = inEpic ? await takeInRevisions(ctx, id, record) : { files: [] };
  // Written only with the record, so that a run that stops before saving leaves nothing half done.
  const withFiles = async () => {
    for (const f of revised.files) await writeInside(ctx.root, f.path, f.text);
    // Outside the hub the epic is a copy kept out of git: it is not committed.
    return revised.files
      .map((f) => f.path)
      .filter((p) => ctx.ws.here.isHub || !p.startsWith(`${ctx.ws.config.paths.epics}/`));
  };
  if (revised.stop) {
    const note = revised.stop;
    if (record.active || created) {
      await save(
        ctx,
        { ...record, active: null, serial: record.serial + (created ? 0 : 1) },
        `cupola: ${id}: stop at blocked`,
      );
    }
    const result = { spec: id, stopped: "blocked", note };
    io.out(opts.json ? JSON.stringify(result) : `${id}: stopped at blocked — ${note}`);
    return 0;
  }

  const { record: updated, action } = next(record, cards, ctx.runner);
  // Nothing starts while it waits: for a revision under agreement (any phase), or for its
  // providers' designs (its design; acceptance does not wait).
  let note: string | undefined;
  if (action.kind === "phase" && inEpic) {
    const pending = await pendingPlan(io, ctx.hub, inEpic, doc.component);
    const waits =
      action.phase === "design"
        ? await waitingFor(
            (c) =>
              ctx.ws.repoOf(c) === ctx.ws.here.slug
                ? ctx.root
                : ctx.ws.checkout(ctx.ws.repoOf(c)).main,
            ctx.ws.config.paths,
            fsTree(ctx.root),
            inEpic,
            doc.component,
          )
        : [];
    note = pending
      ? `R${pending.revision} of ${inEpic}, under agreement, plans to ${pending.plan} it`
      : waits.length > 0
        ? `its design waits for the design of ${waits.join(", ")}`
        : undefined;
  }
  // Nor does a phase whose plan needs a shared e2e environment someone else holds.
  const target =
    action.kind === "phase" ? updated.phases.find((p) => p.name === action.phase) : undefined;
  let taken: string[] = [];
  // Locks live in the repository of each environment's component.
  const project = await projectProfile(ctx.ws, ctx.root, await fsTree(ctx.root).read(E2E_PROFILE));
  if (!note && action.kind === "phase" && target?.needs?.length) {
    const profile = project.profile;
    const unknown = profile ? unknownNeeds(profile, target.needs) : [];
    if (!profile || unknown.length > 0) {
      // The plan cannot be met as written: the phase is given again, to plan again.
      await releaseEnvironments(project.rootOf, target.locks ?? [], id);
      updated.events.push({
        at: ctx.runner.now,
        phase: action.phase,
        what: "replan",
        note: !profile
          ? `${E2E_PROFILE} is not on ${ctx.branch}`
          : `${E2E_PROFILE} has no ${unknown.join(", ")}`,
      });
      delete target.needs;
      delete target.locks;
    }
  }
  if (!note && action.kind === "phase" && target?.needs?.length) {
    const got = await claimEnvironments(project.rootOf, project.profile as Profile, {
      needs: target.needs,
      work: id,
      phase: action.phase,
      runner: ctx.runner,
      marker: updated.active?.id ?? "",
    });
    if ("waiting" in got) note = got.waiting;
    else {
      taken = got.taken;
      target.locks = got.taken;
      for (const over of got.tookOver) {
        updated.events.push({
          at: ctx.runner.now,
          phase: action.phase,
          what: "lock-taken-over",
          note: over,
        });
      }
    }
  }
  if (note) {
    // Nothing runs while it waits, so it holds no shared environment either.
    await releaseEnvironments(
      project.rootOf,
      record.phases.flatMap((p) => p.locks ?? []),
      id,
    );
    if (
      created ||
      revised.files.length > 0 ||
      record.active ||
      updated.events.length !== record.events.length
    ) {
      // Keep what next() recorded (a take-over), but no phase starts and nobody holds the run.
      const released = {
        ...record,
        // Locks it held before are given back while it waits (all or none).
        phases: record.phases.map(({ locks: _, ...p }) => p),
        events: [
          ...record.events,
          ...updated.events.slice(record.events.length).filter((e) => e.what === "taken-over"),
        ],
        active: null,
        serial: record.serial + (created ? 0 : 1),
      };
      await save(ctx, released, `cupola: ${id}: stop at waiting`, withFiles);
    }
    const result = { spec: id, stopped: "waiting", note };
    io.out(opts.json ? JSON.stringify(result) : `${id}: stopped at waiting — ${note}`);
    return 0;
  }
  if (created || revised.files.length > 0 || updated.serial !== record.serial) {
    const what = action.kind === "phase" ? `start ${action.phase}` : `stop at ${action.stopped}`;
    try {
      await save(ctx, updated, `cupola: ${id}: ${what}`, withFiles);
    } catch (error) {
      // A record that says nothing of the locks must not leave them held.
      await releaseEnvironments(project.rootOf, taken, id).catch(() => {});
      throw error;
    }
  }

  if (action.kind === "stop") {
    const result = { spec: id, stopped: action.stopped, note: action.note };
    io.out(
      opts.json ? JSON.stringify(result) : `${id}: stopped at ${action.stopped} — ${action.note}`,
    );
    return 0;
  }

  // Finishing clears the cards, so every No-Go card here belongs to this run's restart.
  const noGoCards = cards
    .filter((c) => c.type === "no-go" && c.effect === "continue")
    .sort((a, b) => a.card - b.card);
  // The only spec of an epic outside the hub writes the epic's own files (its system catalog
  // entries) in the hub, on a branch of their own merged with it: the `system` change.
  let hubFiles: string | undefined;
  let components: { [component: string]: string } | undefined;
  let mounts: Awaited<ReturnType<typeof mountWork>> = [];
  try {
    hubFiles =
      action.phase === "accept" && work.onlySpecOfEpic && doc.epic && !ctx.ws.here.isHub
        ? await systemWorktree(io, ctx, doc.epic)
        : undefined;
    // With every document in the hub, the code the work changes is mounted in its worktree.
    mounts = await mountWork(ctx.ws, ctx.root, id, ctx.branch);
    // An epic's own run checks the components together: each repository's epic branch.
    components =
      doc.kind === "epic" && epic && ctx.ws.repos.length > 1
        ? await epicBranchWorktrees(
            io,
            ctx,
            id,
            epic.front.specs.map((s) => s.component),
          )
        : undefined;
  } catch (error) {
    // The phase cannot be given: what it locked is free for others until it runs again.
    await releaseEnvironments(project.rootOf, taken, id).catch(() => {});
    throw error;
  }
  const given = {
    work: updated.work,
    document: doc.path,
    record: ctx.file,
    cards: join(ctx.dir, "cards"),
    drafts: join(ctx.dir, "drafts"),
    notes: join(ctx.dir, "notes"),
    outcome: join(ctx.dir, "outcome.json"),
    templates: runTemplates(updated.method),
    ...(phaseDef(updated.work.mode, action.phase)?.locks && existsSync(join(ctx.root, E2E_PROFILE))
      ? { e2e: E2E_PROFILE }
      : {}),
    // Other repositories' environments a check may use (their `covers`), copied to read.
    ...(phaseDef(updated.work.mode, action.phase)?.locks && project.others.length > 0
      ? { e2eOthers: project.others }
      : {}),
    ...(target?.locks ? { locks: target.locks } : {}),
    ...(epic ? { epic: epic.path } : {}),
    ...(hubFiles ? { hub: hubFiles } : {}),
    ...(components ? { components } : {}),
    // Code in a repository of its own, mounted here: committed and pushed there, not at the root.
    ...(mounts.length > 0 ? { code: mounts.map((m) => ({ repo: m.slug, dir: m.dir })) } : {}),
    ...(doc.kind === "spec" ? { spec: specPath(id) } : {}),
    // A run restarted at acceptance: the No-Go cards say what the human found wrong.
    ...(noGoCards.length > 0
      ? { noGos: noGoCards.map((c) => join(ctx.dir, "cards", c.file)) }
      : {}),
  };
  if (opts.json) {
    io.out(
      JSON.stringify({
        phase: action.phase,
        skill: action.skill,
        restarted: action.restarted,
        given,
      }),
    );
  } else {
    io.out(
      `${id}: run ${action.phase} with ${action.skill}${action.restarted ? " (restarted)" : ""}`,
    );
    io.out(`  document: ${doc.path}`);
    io.out(
      `  outcome:  write ${given.outcome}, then \`cupola run record ${id} --outcome ${given.outcome}\``,
    );
  }
  return 0;
}

/**
 * `cupola run record <work> --outcome <file>`: records a phase's outcome. A
 * relative path is taken from the repository root, as `run next` gives it.
 */
export async function runRecord(io: Io, id: string, opts: RunOptions): Promise<number> {
  if (!opts.outcome) throw new Error("give the phase outcome: --outcome <file>");
  const ctx = await context(io, id, opts);
  const record = await load(ctx);
  if (!record) {
    throw new Error(`${id} has no progress record; start with \`cupola run next ${id}\``);
  }
  const outcomePath = resolve(ctx.root, opts.outcome);
  if (!inside(ctx.root, outcomePath)) {
    throw new Error(`the outcome must be a file in this repository, not ${opts.outcome}`);
  }
  const outcome = parseOutcome(await readFile(outcomePath, "utf8"));
  const project = await projectProfile(ctx.ws, ctx.root, await fsTree(ctx.root).read(E2E_PROFILE));
  if (outcome.result === "needs-environment") {
    if (!project.profile) {
      throw new RecordError(`needs-environment, but ${E2E_PROFILE} is not on ${ctx.branch}`);
    }
    const unknown = unknownNeeds(project.profile, outcome.environments ?? []);
    if (unknown.length > 0) {
      throw new RecordError(
        `environments: ${unknown.join(", ")} is neither an environment nor a pool of shared environments in ${E2E_PROFILE}`,
      );
    }
  }
  // A spec its epic no longer runs — aborted, or dropped by an agreed revision, while the phase
  // ran — stops here, as `run next` would: the outcome is not recorded.
  // The record names its work: an engine may have rewritten the spec's own block meanwhile.
  const inEpic = record.work.kind === "spec" ? (record.work.epic ?? undefined) : undefined;
  const dropped = inEpic
    ? await droppedBecause(io, ctx.hub, inEpic, record.work.component)
    : undefined;
  if (dropped) {
    const held = record.phases.find((p) => p.state === "running")?.locks ?? [];
    await releaseEnvironments(project.rootOf, held, id);
    const result = { spec: id, stopped: "blocked", note: `${dropped}; it does not run` };
    io.out(
      opts.json
        ? JSON.stringify({ continue: false, result })
        : `${id}: stopped at blocked — ${result.note}`,
    );
    return 0;
  }
  const cards = await readCards(fsTree(ctx.root), id);
  const { record: updated, result } = recordOutcome(
    record,
    outcome,
    { ...ctx.runner, commit: await head(ctx.root) },
    cards,
  );
  // The outcome is merged into the record once the record is written; a copy
  // left in the run directory would go stale.
  const inRunDir = inside(join(ctx.root, ctx.dir), outcomePath);
  const block = await reassert(ctx, updated);
  // The phase ended: its shared environments are free for others.
  const held = record.phases.find((p) => p.state === "running")?.locks ?? [];
  await releaseEnvironments(project.rootOf, held, id);
  await save(ctx, updated, `cupola: ${id}: ${outcome.phase} ${outcome.result}`, async () => {
    if (inRunDir) await rm(assertInsideRepository(ctx.root, outcomePath));
    if (!block) return [];
    await writeInside(ctx.root, block.file, block.text);
    return [block.file];
  });

  // Code committed by the phase is pushed and its change opened as a draft, so that its CI
  // runs while the work is reviewed, not only after the finish.
  const code = await pushCode(io, ctx, id);
  const out = {
    ...(result.continue
      ? { continue: true }
      : { continue: false, result: { spec: id, stopped: result.stopped, note: result.note } }),
    ...(code.length > 0 ? { code } : {}),
  };
  if (opts.json) io.out(JSON.stringify(out));
  else
    io.out(
      result.continue
        ? `${id}: ${outcome.phase} recorded; ask \`cupola run next ${id}\``
        : `${id}: stopped at ${result.stopped} — ${result.note}`,
    );
  return 0;
}

/**
 * `cupola run finish <work> --body-file <f>`: after the runner has looked back
 * over the record, removes the run directory in a last commit,
 * writes the change description, and marks the change ready: acceptance.
 */
export async function runFinish(io: Io, id: string, opts: RunOptions): Promise<number> {
  const ctx = await context(io, id, opts);
  const body = opts.bodyFile ? await readBody(io.cwd, opts.bodyFile) : undefined;
  const host = (io.host ?? codeHost)(ctx.root);
  const change = await host.findChange(ctx.branch);
  if (change?.state !== "open") {
    throw new Error(`${id} has no open change; open it with \`cupola change open ${id}\``);
  }
  const record = await load(ctx);
  const finishCommit = `cupola: ${id}: finish`;
  let finishedWork: Record["work"] | undefined;
  // An epic's release across repositories; one release is the hub's alone.
  const releases =
    ctx.branch === epicBranchName(id) && ctx.ws.repos.length > 1
      ? releasesOf(ctx.ws, (await epicOf(ctx, id)).front.specs)
      : [];
  const hubRelease = () =>
    releases.find((r) => r.repo.slug === ctx.ws.hub.slug) ?? {
      repo: ctx.ws.hub,
      order: 1,
      of: 1,
    };

  if (!record) {
    // A finish that removed the record but stopped before the change was ready resumes
    // here, checking the description against the record as it was before the finish.
    const last = await git(ctx.root, ["log", "-1", "--format=%s"]);
    if (last !== finishCommit) throw new Error(`${id} has no progress record to finish`);
    const before = gitTree(ctx.root, "HEAD^");
    const raw = await before.read(ctx.file);
    if (raw === undefined)
      throw new Error(`${id}: the commit before ${finishCommit} has no record`);
    finishedWork = parseRecord(raw).work;
    // The description was written before the record was removed; a new one replaces it.
    if (body === undefined && (await host.body(change.number)).trim() === "") {
      throw new Error(`${change.url} has no description; give one with --body-file <file>`);
    }
    if (body !== undefined) {
      const ref = await git(ctx.root, ["rev-parse", "--short", "HEAD^"]);
      const described = await describe(io, before, ctx, parseRecord(raw), body, ref);
      await host.setBody(
        change.number,
        releases.length > 1 ? releaseBody(described, hubRelease(), releases) : described,
      );
    }
    await pushBranch(ctx.root, ctx.branch); // the finish commit, if its push failed
  } else {
    if (record.active && record.active.session !== ctx.runner.session) {
      throw new Error(
        `${id} is being run by ${record.active.who} (session ${record.active.session}); finish from that session, or take it over with \`cupola run next ${id} --take-over ${record.active.id}\``,
      );
    }
    const left = record.phases.filter((p) => p.state !== "done" && p.state !== "skipped");
    if (left.length > 0) {
      throw new Error(
        `${id} still has phases to run: ${left.map((p) => `${p.name} (${p.state})`).join(", ")}`,
      );
    }
    const unanswered = (await readCards(fsTree(ctx.root), id)).filter((c) => !c.answered);
    if (unanswered.length > 0) {
      throw new Error(`${id} has unanswered cards: ${unanswered.map((c) => c.card).join(", ")}`);
    }
    if (body === undefined)
      throw new Error("give the final change description: --body-file <file>");
    // The description goes first: if anything after it fails, finishing again picks up from there.
    const ref = await head(ctx.root);
    const described = await describe(io, fsTree(ctx.root), ctx, record, body, ref);
    await host.setBody(
      change.number,
      releases.length > 1 ? releaseBody(described, hubRelease(), releases) : described,
    );
    // Reactions given in a session while it ran are kept: the gate it now reaches processes them.
    await removeRunDir(ctx.root, ctx.dir);
    await commitPaths(ctx.root, ctx.branch, [ctx.dir], finishCommit);
  }

  // The system change first: if it cannot be opened, the spec is not offered for acceptance alone.
  const work = record?.work ?? finishedWork;
  const system =
    work?.kind === "spec" &&
    work.epic &&
    !ctx.ws.here.isHub &&
    (await epicOf(ctx, work.epic)).front.specs.length === 1
      ? await openSystemChange(io, ctx, work.epic)
      : undefined;
  // With every document in the hub, the code changes are ready with it, after it was described.
  const code = await finishCode(io, ctx, id, change);
  if (change.draft) await host.markReady(change.number);
  // The other repositories' release changes take the same description, each with its place.
  const released: { order: number; url: string }[] = [];
  if (releases.length > 1) {
    const text = await host.body(change.number);
    for (const rel of releases) {
      if (rel.repo.slug === ctx.ws.hub.slug) {
        released.push({ order: rel.order, url: change.url });
        continue;
      }
      const there = ctx.ws.host(io, rel.repo.slug);
      const other = await there.findChange(ctx.branch);
      if (other?.state !== "open") {
        throw new Error(
          `the release change of ${rel.repo.slug} is not open; open it with \`cupola change open ${id}\``,
        );
      }
      await there.setBody(other.number, releaseBody(text, rel, releases));
      if (other.draft) await there.markReady(other.number);
      released.push({ order: rel.order, url: other.url });
    }
  }
  // Every repository's release change, in the order they are merged.
  const changes = released.sort((a, b) => a.order - b.order).map((r) => r.url);
  const gate = ctx.branch === epicBranchName(id) ? "release" : "acceptance";
  const where =
    changes.length > 1
      ? `${changes.join(", then ")} (merged in this order)`
      : code.length > 0
        ? `${code.join(", ")}, then ${change.url} (merged in this order)`
        : change.url;
  const result = {
    spec: id,
    stopped: gate,
    note: `ready for ${gate === "release" ? "release" : "acceptance"}: ${where}${system ? `, with the system change ${system}` : ""}`,
    ...(system ? { system } : {}),
    ...(changes.length > 1 ? { changes } : {}),
    ...(code.length > 0 ? { code } : {}),
  };
  io.out(opts.json ? JSON.stringify(result) : `${id}: ${result.note}`);
  return 0;
}

/**
 * `cupola run end <work>`: carries out an answered card whose effect ends the
 * run. `abort` closes the change; `to-case` files
 * the record's case drafts first. The branch is kept for reference, and the
 * work's status becomes *dropped*.
 */
export async function runEnd(io: Io, id: string, opts: RunOptions): Promise<number> {
  const ws = await workspace(io);
  const root = ws.root;
  const branch = await workBranch(root);
  if (!runsOn(branch, id)) {
    throw new Error(`${id} runs on ${workBranchName(id)}, but this checkout is on ${branch}`);
  }
  const ctx = { root, branch, dir: runDir(id), file: join(runDir(id), "record.json") };
  const record = await load(ctx as Context);
  if (!record) throw new Error(`${id} has no progress record`);
  const ending = endingCard(record, await readCards(fsTree(root), id));
  if (!ending) throw new Error(`no answered card ends ${id}'s run`);
  if (ending.effect === "revise-epic") {
    throw new Error(`card ${ending.card} chose to revise the epic: that is \`cupola-epic-revise\``);
  }
  const host = (io.host ?? codeHost)(root);
  const change = await host.findChange(branch);
  // Problems the run found are filed either way. The stop-fix card's own case
  // is filed only by to-case: abort leaves it unfiled.
  if (ending.effect === "to-case" && !(ending.case && record.drafts.includes(ending.case))) {
    throw new Error(
      `card ${ending.card} chose to-case, but names no case draft of the record in \`case:\``,
    );
  }
  const drafts: string[] = [];
  const cupolaIssues: string[] = [];
  for (const d of record.drafts) {
    if (ending.effect === "abort" && d === ending.case) continue;
    const text = await fsTree(root).read(join(ctx.dir, "drafts", d));
    if (text === undefined) continue;
    if (parseFrontMatter(text).data.kind === "case") drafts.push(text);
    else cupolaIssues.push(join(ctx.dir, "drafts", d));
  }
  const cases = await fileCases(io, drafts);
  const owed = record.outside.filter((o) => o.cleanup !== "done");
  if (change?.state === "open") {
    const lines = [
      `Ended by card ${ending.card} (${ending.effect}).`,
      ...cases.map((c) => `Filed as case \`${c.id}\`: ${c.url}`),
      ...owed.map((o) => `Left outside the repository: ${o.kind} ${o.id} (${o.where})`),
      ...cupolaIssues.map((p) => `Cupola issue draft for a human to file: \`${p}\` on ${branch}`),
      `The branch ${branch} is kept for reference.`,
    ];
    await host.closeChange(change.number, lines.join("\n"));
  }
  const result = {
    spec: id,
    ended: ending.effect,
    card: ending.card,
    cases,
    outside: owed,
    cupolaIssues,
    change: change?.url ?? null,
  };
  io.out(
    opts.json ? JSON.stringify(result) : `${id}: ended (${ending.effect}) by card ${ending.card}`,
  );
  return 0;
}

/** GitHub refuses descriptions longer than this; keep a margin below it. */
const MAX_BODY = 60_000;

/**
 * The final description: the runner's text, which must name every resource
 * left outside the repository, followed by the case drafts, which the record's
 * removal would otherwise lose until the tracker files them. When they do not
 * fit, each is replaced by the command that shows it at `ref`.
 */
async function describe(
  io: Io,
  tree: Tree,
  ctx: Context,
  record: Record,
  body: string,
  ref: string,
): Promise<string> {
  const owed = record.outside.filter((o) => o.cleanup !== "done" && !names(body, o.id));
  if (owed.length > 0) {
    throw new Error(
      `the change description must name what is left outside the repository: ${owed.map((o) => `${o.kind} ${o.id}`).join(", ")}`,
    );
  }
  if (record.drafts.length === 0) return body;
  // Case drafts are filed now; drafts of issues for Cupola itself leave the
  // project only when a human files them, so they stay in the description for the report.
  const drafts: { name: string; path: string; text: string }[] = [];
  const cases: string[] = [];
  for (const d of record.drafts) {
    const path = join(ctx.dir, "drafts", d);
    const text = await tree.read(path);
    if (text === undefined) throw new Error(`case draft ${d} is in the record but not in drafts/`);
    if (parseFrontMatter(text).data.kind === "case") cases.push(text);
    else drafts.push({ name: d, path, text: text.trim() });
  }
  const filed = await fileCases(io, cases);
  const listed =
    filed.length === 0
      ? body.trimEnd()
      : `${body.trimEnd()}\n\n## Cases filed\n\n${filed.map((c) => `- \`${c.id}\` — ${c.title} (${c.url})`).join("\n")}`;
  if (drafts.length === 0) return `${listed}\n`;
  const section = (parts: string[]) =>
    `${listed}\n\n<details><summary>Cupola issue drafts for a human to file (${drafts.length})</summary>\n\n${parts.join("\n\n")}\n\n</details>\n`;
  const full = section(drafts.map((d) => `### ${d.name}\n\n${fenced(d.text)}`));
  if (full.length <= MAX_BODY) return full;
  const pointers = section(drafts.map((d) => `### ${d.name}\n\n\`git show ${ref}:${d.path}\``));
  if (pointers.length <= MAX_BODY) return pointers;
  throw new Error(
    `the change description is longer than GitHub accepts (${body.length} characters); shorten it`,
  );
}

/**
 * Files case drafts through the tracker. A draft this work already filed — the
 * same id from the same origin — is not filed again, so a finish that stopped
 * midway can run again; an id another case holds is refused.
 */
export async function fileCases(io: Io, drafts: string[]): Promise<CaseSummary[]> {
  if (drafts.length === 0) return [];
  const tracker = await trackerOf(io);
  const existing = await tracker.list();
  const day = await today(io);
  const filed: CaseSummary[] = [];
  for (const draft of drafts) {
    const doc = fromDraft(draft, day);
    const { id, data } = parseCase(doc);
    const taken = existing.find((c) => c.id === id);
    if (filed.some((c) => c.id === id)) continue; // the same draft listed twice
    if (!taken) {
      const one = await tracker.file(doc);
      filed.push(one);
      existing.push(one);
      continue;
    }
    const shown = await tracker.show(id);
    const origin = shown ? parseFrontMatter(shown.text).data.origin : undefined;
    if (data.origin === undefined || origin !== data.origin) {
      throw new Error(
        `case id ${id} is taken by another case (${taken.url}); rename the draft and its entry in the record`,
      );
    }
    filed.push(taken);
  }
  return filed;
}

/** Text in a code fence longer than any run of backticks inside it, so it cannot break out. */
function fenced(text: string): string {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = "`".repeat(longest + 1);
  return `${fence}markdown\n${text}\n${fence}`;
}

/** Whether the text names an id as a whole word, not as part of another. */
function names(text: string, id: string): boolean {
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![\\w-])${escaped}(?![\\w-])`).test(text);
}

/** Whether `path` is `dir` itself or lies under it. */
function inside(dir: string, path: string): boolean {
  const rel = relative(dir, resolve(path));
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** The line that heads the hub description's list of code changes, which the finish writes once. */
const CODE_LIST = "Merged first, each into its own repository:";

/**
 * After a phase of a work item whose code is in repositories of its own:
 * what it committed there is pushed, and its change opened as a
 * draft once there is something on it, next to the hub's open change. A
 * failure here does not undo the recorded phase: it is said, and the next
 * record or the finish pushes again. Returns the code changes' URLs.
 */
async function pushCode(io: Io, ctx: Context, id: string): Promise<string[]> {
  if (ctx.ws.config.documents !== "hub" || ctx.branch === epicBranchName(id)) return [];
  try {
    const hub = await (io.host ?? codeHost)(ctx.root).findChange(ctx.branch);
    if (hub?.state !== "open") return [];
    const opened = await openCodeChanges(io, ctx.ws, ctx.root, id, ctx.branch, {
      title: `Code: ${id}`,
      hub,
      ready: false,
    });
    return opened.flatMap((c) => (c.change ? [c.change.url] : []));
  } catch (error) {
    io.err(`warning: the code was not pushed: ${(error as Error).message}`);
    return [];
  }
}

/**
 * At the finish of a work item whose code is in repositories of its own:
 * each code change is opened if it was not (its branch had
 * nothing on it before), takes the hub's description after its own lines,
 * and is marked ready; the hub's description lists them. A code repository
 * the work changed nothing in has no change. Returns the code changes' URLs.
 */
async function finishCode(
  io: Io,
  ctx: Context,
  id: string,
  change: { number: number; url: string; state: "open" | "merged" | "closed"; draft: boolean },
): Promise<string[]> {
  if (ctx.ws.config.documents !== "hub" || ctx.branch === epicBranchName(id)) return [];
  const host = (io.host ?? codeHost)(ctx.root);
  // Everything committed in a code repository is pushed to its change before it is offered for acceptance.
  await mountWork(ctx.ws, ctx.root, id, ctx.branch);
  const opened = await openCodeChanges(io, ctx.ws, ctx.root, id, ctx.branch, {
    title: `Code: ${id}`,
    hub: change,
    ready: true,
  });
  const codes = opened.filter((c) => c.change);
  if (codes.length === 0) return [];
  const text = await host.body(change.number);
  const listed = text.includes(CODE_LIST)
    ? text
    : `${text.trimEnd()}\n\n## Code\n\n${CODE_LIST}\n\n${codes
        .map((c) => `- ${c.slug}: ${c.change?.url}`)
        .join("\n")}\n`;
  if (listed !== text) await host.setBody(change.number, listed);
  const urls: string[] = [];
  for (const c of codes) {
    const code = c.change;
    if (!code) continue;
    // Merged already (after an interrupted finish, the human merged the ready code change): kept.
    if (code.state === "merged") {
      urls.push(code.url);
      continue;
    }
    if (code.state !== "open") {
      throw new Error(`the code change of ${c.slug} is ${code.state}, not open: ${code.url}`);
    }
    await c.host.setBody(code.number, codeBody(id, change.url, text));
    if (code.draft) await c.host.markReady(code.number);
    urls.push(code.url);
  }
  return urls;
}

/** The hub's worktree on `cupola/<epic>-system`, where the epic's own files are written. */
async function systemWorktree(io: Io, ctx: Context, epic: string): Promise<string> {
  const lines: string[] = [];
  await worktree({ ...io, cwd: ctx.ws.hub.main, out: (l) => lines.push(l) }, systemWork(epic), {
    json: true,
  });
  return (JSON.parse(lines.join("\n")) as { path: string }).path;
}

/** The work id of an epic's `system` change. */
export function systemWork(epic: string): string {
  return `${epic}-system`;
}

/**
 * At the finish of an epic's only spec outside the hub: the `system` change,
 * opened ready from what the accept phase committed in the hub, unless it
 * committed nothing. Undefined when there is none.
 */
async function openSystemChange(io: Io, ctx: Context, epic: string): Promise<string | undefined> {
  const branch = workBranchName(systemWork(epic));
  const hub = ctx.ws.hub.main;
  const host = ctx.ws.host(io, ctx.ws.hub.slug);
  const found = await host.findChange(branch);
  if (found?.state === "open") {
    if (found.draft) await host.markReady(found.number);
    return found.url;
  }
  const base = await originDefaultBranch(hub);
  if (!base) throw new Error(`cannot tell origin's default branch of the hub`);
  // What the accept phase wrote: uncommitted is an error, not nothing; the local branch is
  // pushed when it is ahead; origin's branch counts when this machine has none.
  const path = join(dirname(hub), `${basename(hub)}.worktrees`, systemWork(epic));
  if (existsSync(path) && (await git(path, ["status", "--porcelain"])) !== "") {
    throw new Error(
      `${path} has uncommitted changes: the accept phase's system entries must be committed first`,
    );
  }
  await git(hub, ["fetch", "--quiet", "origin", `+refs/heads/${base}:refs/remotes/origin/${base}`]);
  const local = await git(hub, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]).catch(
    () => "",
  );
  // Pushed only when the phase committed something: an empty branch is not a change.
  if (
    local !== "" &&
    (await git(hub, ["rev-list", "--count", `refs/remotes/origin/${base}..${local}`])) !== "0"
  ) {
    await git(hub, [
      "push",
      "--quiet",
      "-u",
      "origin",
      `refs/heads/${branch}:refs/heads/${branch}`,
    ]);
  }
  try {
    await git(hub, ["ls-remote", "--exit-code", "--heads", "origin", `refs/heads/${branch}`]);
  } catch (error) {
    // Exit 2: origin has no such branch, so the phase wrote nothing for the hub. Anything else
    // (origin unreachable) must not pass for that.
    if ((error as { code?: number }).code === 2) return undefined;
    throw new Error(
      `cannot reach the hub's origin to look for ${branch}; finish again when it is reachable`,
    );
  }
  await git(hub, [
    "fetch",
    "--quiet",
    "origin",
    `+refs/heads/${branch}:refs/remotes/origin/${branch}`,
  ]);
  const files = (
    await git(hub, [
      "diff",
      "--name-only",
      `refs/remotes/origin/${base}...refs/remotes/origin/${branch}`,
    ])
  )
    .split("\n")
    .filter(Boolean);
  if (files.length === 0) return undefined;
  const body = [
    `<!-- cupola:change ${JSON.stringify({ kind: "system", work: epic, method: 1 })} -->`,
    "## Release",
    "",
    `Merged with the release of epic \`${epic}\` — its \`spec\` change; nothing to judge on its own.`,
    "",
    "## Related",
    "",
    `Refs: epic \`${epic}\` · spec \`${ctx.branch.replace(/^cupola\//, "")}\``,
    "",
    "## Contents",
    "",
    ...files.map((f) => `- ${f}`),
    "",
  ].join("\n");
  const change = await host.openChange({
    branch,
    base,
    title: `System: ${epic}`,
    body,
    draft: false,
  });
  return change.url;
}

/** Each component's worktree of the epic branch, made or caught up in its repository. */
async function epicBranchWorktrees(
  io: Io,
  ctx: Context,
  epic: string,
  components: string[],
): Promise<{ [component: string]: string }> {
  const out: { [component: string]: string } = {};
  for (const c of [...new Set(components)]) {
    const slug = ctx.ws.repoOf(c);
    const path = resolveComponents(ctx.ws.config).find((x) => x.name === c)?.path ?? ".";
    let root = ctx.root;
    if (slug !== ctx.ws.here.slug) {
      const lines: string[] = [];
      await worktree({ ...io, out: (l) => lines.push(l) }, epic, {
        json: true,
        epicBranch: true,
        inRepo: ctx.ws.checkout(slug).main,
      });
      root = (JSON.parse(lines.join("\n")) as { path: string }).path;
    }
    out[c] = path === "." ? root : join(root, path);
  }
  return out;
}

/** Removes a run's directory, all but the reactions kept for its gate. */
async function removeRunDir(root: string, dir: string): Promise<void> {
  const full = assertInsideRepository(root, dir);
  if (!existsSync(full)) return;
  const entries = await readdir(full);
  if (!entries.includes("reactions")) return rm(full, { recursive: true, force: true });
  for (const entry of entries) {
    if (entry === "reactions") continue;
    await rm(join(full, entry), { recursive: true, force: true });
  }
}

import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { checkAdrs } from "../adr.js";
import { behaviorDirs, loadCatalog, renderIndex } from "../catalog.js";
import {
  checkCatalog,
  checkFixCatalog,
  checkFixMarkers,
  checkIndexes,
  checkOrphans,
  checkPlaceholders,
  checkStrayCatalog,
  type Problem,
} from "../check.js";
import {
  type Config,
  EPIC_FILE,
  epicCardsDir,
  epicPath,
  loadConfig,
  resolveComponents,
} from "../config.js";
import { checkProfile, E2E_PROFILE } from "../e2e.js";
import { checkEpic, parseEpic } from "../epic.js";
import { checkExecution } from "../execution.js";
import { git, originDefaultBranch } from "../git.js";
import type { Io } from "../io.js";
import { repoRoot } from "../repo.js";
import {
  checkRunbook,
  executionsDir,
  parseRunbook,
  RUNBOOK_FILE,
  RunbookFront,
  runbookPath,
} from "../runbook.js";
import { writeInside } from "../safe-write.js";
import {
  buildTrace,
  type CodeSource,
  type EpicExamples,
  findAllMarkers,
  type Marker,
  readReports,
} from "../trace.js";
import { fsTree, gitTree } from "../tree.js";
import { findSpecDocument, readCardsIn } from "../work.js";
import { checkoutDirs, identifyRepo, type Workspace, workspace } from "../workspace.js";

/**
 * `cupola trace [<area>] [--index]`: the map requirement → tests → latest
 * result, unverified entries, and orphaned tags. `--index`
 * regenerates each behavior directory's README.md.
 */
export async function trace(
  io: Io,
  area: string | undefined,
  opts: { json: boolean; index: boolean },
): Promise<number> {
  const root = await repoRoot(io.cwd);
  const config = await loadConfig(root);
  const repo = await repoHere(io, root, config);
  const areas = await loadCatalog(root, config, repo);

  if (opts.index) {
    const written: string[] = [];
    for (const { dir } of behaviorDirs(config, repo)) {
      const own = areas.filter((a) => a.dir === dir);
      if (own.length === 0) continue;
      await writeInside(root, join(dir, "README.md"), renderIndex(own));
      written.push(join(dir, "README.md"));
    }
    io.out(
      opts.json
        ? JSON.stringify({ written })
        : written.length
          ? `wrote ${written.join(", ")}`
          : "no areas yet",
    );
    return 0;
  }

  const selected = area ? areas.filter((a) => a.area === area) : areas;
  if (area && selected.length === 0) throw new Error(`no area ${area} in the catalog`);
  // In the hub, the other repositories are cloned inside it: their reports are theirs.
  const ws = await workspace({ ...io, cwd: root }).catch(() => undefined);
  const named = ws?.here.isHub === true ? await checkoutDirs(ws.hub.main) : new Map();
  const clones =
    ws?.here.isHub === true
      ? ws.slugs
          .filter((x) => x !== ws.hub.slug)
          .map((x) => named.get(x.toLowerCase()) ?? x.split("/")[1] ?? x)
      : [];
  const reports = await readReports(root, config.verification.test_reports, [
    ...clones,
    ...clones.map((c) => `${c}.worktrees`),
  ]);
  const t = buildTrace(
    selected,
    await findAllMarkers(
      root,
      await codeSources(root, config, ws),
      behaviorDirs(config, repo).map((d) => d.dir),
    ),
    reports.results,
    reports.warnings,
    await epicExamples(root, config),
  );
  if (area) t.orphans = [];
  if (opts.json) {
    io.out(JSON.stringify(t));
    return 0;
  }
  const count = (s: string) => t.entries.filter((e) => e.status === s).length;
  io.out(
    `${t.entries.length} entries: ${count("passing")} passing, ${count("failing")} failing, ` +
      `${count("no-result")} tested without a result, ${count("unverified")} unverified, ` +
      `${count("manual") + count("untestable")} manual or untestable`,
  );
  for (const e of t.entries.filter((e) => e.status === "failing" || e.status === "unverified")) {
    io.out(`  ${e.status}: ${e.id} (${e.path})`);
  }
  for (const o of t.orphans) io.out(`  orphaned: @req ${o.ref} at ${o.file}:${o.line}`);
  for (const w of t.warnings) io.out(`  warning: ${w}`);
  return 0;
}

/** `cupola check`: self-checks a change before it is opened. */
export async function check(io: Io, opts: { json: boolean }): Promise<number> {
  const root = await repoRoot(io.cwd);
  const config = await loadConfig(root);
  const repo = await repoHere(io, root, config);
  const areas = await loadCatalog(root, config, repo);
  const ws =
    config.documents === "hub"
      ? await workspace({ ...io, cwd: root }).catch(() => undefined)
      : undefined;
  const t = buildTrace(
    areas,
    await findAllMarkers(
      root,
      config.documents === "hub" ? await codeSources(root, config, ws) : [],
      behaviorDirs(config, repo).map((d) => d.dir),
    ),
    [],
  );
  const problems: Problem[] = [
    ...checkCatalog(areas, config, repo),
    ...checkOrphans(t.orphans),
    ...(await checkIndexes(root, areas, config, repo)),
    ...(await checkStrayCatalog(root, config, repo)),
    ...(await checkPlaceholders(root, areas)),
    ...(await checkWork(root, config)),
    ...(await checkEpics(root, config)),
    ...(await checkRunbooks(root, config)),
    ...(await checkEpicRefs(root, config, t.epicRefs)),
    ...(await checkAdrs(root, config.paths.adr)),
    ...(await checkE2eProfile(root, config)),
  ];
  if (opts.json) io.out(JSON.stringify({ ok: problems.length === 0, problems }));
  else if (problems.length === 0) io.out("No problems found.");
  else for (const p of problems) io.out(`${p.file}${p.line ? `:${p.line}` : ""}: ${p.message}`);
  return problems.length === 0 ? 0 : 1;
}

/** The examples each requirement of every epic rests on (its `examples` field). */
async function epicExamples(root: string, config: Config): Promise<EpicExamples> {
  const epics = config.paths.epics;
  const out: EpicExamples = new Map();
  // Outside the hub, the hub's agreed epics.
  const ws = await workspace({ out: () => {}, err: () => {}, cwd: root }).catch(() => undefined);
  let files: { name: string; read: () => Promise<string | undefined> }[];
  if (ws && !ws.here.isHub) {
    const base = await originDefaultBranch(ws.hub.main);
    const tree = gitTree(ws.hub.main, base ? `refs/remotes/origin/${base}` : "HEAD");
    files = (await tree.dirs(epics)).map((id) => ({
      name: id,
      read: () => tree.read(epicPath(config.paths, id)),
    }));
  } else {
    const here = fsTree(root);
    files = (await here.dirs(epics)).map((id) => ({
      name: id,
      read: () => here.read(epicPath(config.paths, id)),
    }));
  }
  for (const f of files) {
    const byId = new Map<string, string[]>();
    for (const e of parseEpic((await f.read()) ?? "").entries) {
      const examples = e.fields.find((x) => x.key === "examples")?.value ?? "";
      byId.set(
        e.id,
        examples.split(/[,\s]+/).filter((x) => /^X\d+$/.test(x)),
      );
    }
    out.set(f.name, byId);
  }
  return out;
}

/** The e2e profile, when the repository has one. */
async function checkE2eProfile(root: string, config: Config): Promise<Problem[]> {
  const path = join(root, E2E_PROFILE);
  if (!existsSync(path)) return [];
  const all = resolveComponents(config);
  const here = await repoHere({ out: () => {}, err: () => {}, cwd: root }, root, config);
  const own = all.filter((c) => c.repo.toLowerCase() === here.toLowerCase());
  return checkProfile(
    await readFile(path, "utf8"),
    all.map((c) => c.name),
    own.map((c) => c.name),
  );
}

/** Every epic in the hub. */
async function checkEpics(root: string, config: Config): Promise<Problem[]> {
  const { epics } = config.paths;
  const dir = join(root, epics);
  // Outside the hub, the epics are copies of the hub's agreed ones: checked in the hub.
  if (!existsSync(dir) || (await hubEpics(root, config))) return [];
  const components = resolveComponents(config).map((c) => c.name);
  const here = fsTree(root);
  const runbooks = new Map<string, string[]>();
  for (const id of await here.dirs(config.paths.runbooks)) {
    const raw = await here.read(runbookPath(config.paths, id));
    if (raw === undefined) continue;
    const front = RunbookFront.safeParse(parseRunbook(raw).front);
    runbooks.set(id, front.success ? Object.keys(front.data.params) : []);
  }
  const problems: Problem[] = [];
  // An epic is a folder: its document and its cards.
  for (const f of (await here.list(epics)).filter((f) => f.endsWith(".md")).sort()) {
    problems.push({
      file: `${epics}/${f}`,
      message: `an epic is a folder: move it to ${epics}/${f.slice(0, -3)}/${EPIC_FILE}`,
    });
  }
  for (const id of (await here.dirs(epics)).sort()) {
    const path = epicPath(config.paths, id);
    const text = await here.read(path);
    if (text === undefined) {
      problems.push({
        file: `${epics}/${id}`,
        message: `no ${EPIC_FILE}: an epic's folder holds it`,
      });
      continue;
    }
    problems.push(...checkEpic(path, text, components, runbooks));
    problems.push(...(await checkEpicCards(root, epicCardsDir(config.paths, id))));
  }
  return problems;
}

/**
 * An epic's decision cards: numbered files `<n>-<slug>.md`, each a `decision`
 * whose options all continue — at the start gate an answer is reflected in the epic, it
 * starts or ends nothing. Open cards are no problem: the start gate is where they are answered.
 */
async function checkEpicCards(root: string, dir: string): Promise<Problem[]> {
  const problems: Problem[] = [];
  let cards: Awaited<ReturnType<typeof readCardsIn>>;
  try {
    cards = await readCardsIn(fsTree(root), dir);
  } catch (error) {
    return [{ file: dir, message: (error as Error).message }];
  }
  const seen = new Set<number>();
  for (const c of cards) {
    const file = `${dir}/${c.file}`;
    if (seen.has(c.card)) problems.push({ file, message: `card ${c.card} is numbered twice` });
    seen.add(c.card);
    if (!c.file.startsWith(`${c.card}-`))
      problems.push({ file, message: `card ${c.card}: its file name starts with ${c.card}-` });
    if (c.type !== "decision")
      problems.push({ file, message: `an epic's card is a decision, not ${c.type}` });
    const other = (c.offers ?? []).filter((e) => e !== "continue");
    if (other.length > 0)
      problems.push({
        file,
        message: `an epic's card only continues (its answer is reflected in the epic), not ${other.join(", ")}`,
      });
  }
  return problems;
}

/** Every runbook in the hub. */
async function checkRunbooks(root: string, config: Config): Promise<Problem[]> {
  const { runbooks } = config.paths;
  const dir = join(root, runbooks);
  if (!existsSync(dir) || (await hubEpics(root, config))) return [];
  const components = resolveComponents(config).map((c) => c.name);
  const problems: Problem[] = [];
  const here = fsTree(root);
  // A runbook is a folder: its document and its executions.
  for (const f of (await here.list(runbooks)).filter((f) => f.endsWith(".md")).sort()) {
    problems.push({
      file: `${runbooks}/${f}`,
      message: `a runbook is a folder: move it to ${runbooks}/${f.slice(0, -3)}/${RUNBOOK_FILE}`,
    });
  }
  for (const id of (await here.dirs(runbooks)).sort()) {
    const path = runbookPath(config.paths, id);
    const raw = await here.read(path);
    if (raw === undefined) {
      problems.push({
        file: `${runbooks}/${id}`,
        message: `no ${RUNBOOK_FILE}: a runbook's folder holds it`,
      });
      continue;
    }
    problems.push(...checkRunbook(path, raw, components));
    const steps = parseRunbook(raw).steps.map((s) => s.id);
    const dir = executionsDir(config.paths, id);
    for (const f of (await here.list(dir)).sort()) {
      if (!/^\d+\.md$/.test(f)) {
        problems.push({ file: `${dir}/${f}`, message: "an execution is numbered: <n>.md" });
        continue;
      }
      problems.push(
        ...checkExecution(`${dir}/${f}`, (await here.read(`${dir}/${f}`)) ?? "", steps),
      );
    }
  }
  return problems;
}

/**
 * Tests tagged with an epic's IDs (`@req <epic>#X1`, `#E2`, `#C1.g1`) before
 * catalog entries exist: the epic and the entry must exist. A
 * repository without the epics directory is not the hub, and cannot tell.
 */
async function checkEpicRefs(root: string, config: Config, refs: Marker[]): Promise<Problem[]> {
  if (refs.length === 0) return [];
  const hub = await hubEpics(root, config);
  if (hub) return checkRefsIn(refs, config, hub);
  const dir = join(root, config.paths.epics);
  if (!existsSync(dir)) return [];
  return checkRefsIn(refs, config, (epicId) => fsTree(root).read(epicPath(config.paths, epicId)));
}

/**
 * Outside the hub, the epics are the hub's agreed ones: its origin's
 * default branch, read through its checkout. Undefined in the hub itself.
 */
async function hubEpics(
  root: string,
  config: Config,
): Promise<((epic: string) => Promise<string | undefined>) | undefined> {
  const ws = await workspace({ out: () => {}, err: () => {}, cwd: root }).catch(() => undefined);
  if (!ws || ws.here.isHub) return undefined;
  const base = await originDefaultBranch(ws.hub.main);
  const tree = gitTree(ws.hub.main, base ? `refs/remotes/origin/${base}` : "HEAD");
  return (epic) => tree.read(epicPath(config.paths, epic));
}

async function checkRefsIn(
  refs: Marker[],
  config: Config,
  read: (epic: string) => Promise<string | undefined>,
): Promise<Problem[]> {
  const epics = new Map<string, Set<string> | undefined>();
  const problems: Problem[] = [];
  for (const m of refs) {
    const [epicId = "", id = ""] = m.ref.split("#");
    if (!epics.has(epicId)) {
      const text = await read(epicId);
      if (text === undefined) epics.set(epicId, undefined);
      else {
        const ids = new Set<string>();
        for (const e of parseEpic(text).entries) {
          ids.add(e.id);
          if (e.type === "C") for (const f of e.fields) ids.add(`${e.id}.${f.key}`);
        }
        epics.set(epicId, ids);
      }
    }
    const ids = epics.get(epicId);
    if (!ids)
      problems.push({
        file: m.file,
        line: m.line,
        message: `@req ${m.ref}: no ${epicPath(config.paths, epicId)}`,
      });
    else if (!ids.has(id)) {
      problems.push({
        file: m.file,
        line: m.line,
        message: `@req ${m.ref}: epic ${epicId} has no ${id}`,
      });
    }
  }
  return problems;
}

/**
 * Checks of the work item this checkout is on, by its branch `cupola/<id>`.
 * Only a fix has its own: it is measured against where it left origin's
 * default branch.
 */
async function checkWork(root: string, config: Config): Promise<Problem[]> {
  let branch: string;
  try {
    branch = await git(root, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  } catch {
    return [];
  }
  const id = /^cupola\/(.+)$/.exec(branch)?.[1];
  if (!id) return [];
  let doc: Awaited<ReturnType<typeof findSpecDocument>>;
  try {
    doc = await findSpecDocument(fsTree(root), config, id);
  } catch {
    return [];
  }
  if (doc.kind !== "fix") return [];
  const own = resolveComponents(config).find((c) => c.name === doc.component)?.code?.dir;
  const target = await originDefaultBranch(root);
  if (!target) {
    return [
      { file: ".", message: "cannot tell origin's default branch, so the fix cannot be checked" },
    ];
  }
  // Measured from where the fix left origin's default branch as it is now, so that main
  // merged into the fix's branch is not taken for the fix's own change.
  let base: string;
  try {
    await git(root, ["fetch", "--quiet", "origin", target]);
    base = await git(root, ["merge-base", "HEAD", "FETCH_HEAD"]);
  } catch {
    return [
      { file: ".", message: `cannot fetch origin's ${target}, so the fix cannot be checked` },
    ];
  }
  const dirs = behaviorDirs(
    config,
    await repoHere({ out: () => {}, err: () => {}, cwd: root }, root, config),
  ).map((d) => d.dir);
  // Code mounted here is measured the same way, from where its branch left its own default branch.
  const codeAt = async (dir: string): Promise<string | undefined> => {
    const there = join(root, dir);
    const own = await originDefaultBranch(there);
    if (!own) return undefined;
    try {
      await git(there, ["fetch", "--quiet", "origin", own]);
      return await git(there, ["merge-base", "HEAD", "FETCH_HEAD"]);
    } catch {
      return undefined;
    }
  };
  // A repository whose base cannot be told is left out of both sides, and said so.
  const measured: string[] = [];
  const bases = new Map<string, string>();
  const unmeasured: Problem[] = [];
  for (const dir of codeDirs(config)) {
    if (!existsSync(join(root, dir, ".git"))) continue;
    const at = await codeAt(dir);
    if (at) {
      measured.push(dir);
      bases.set(dir, at);
    } else if (dir === own)
      // Only the fix's own code matters: another repository that cannot be measured is left out.
      unmeasured.push({
        file: dir,
        message: `cannot tell where ${dir} left its default branch, so the fix's code there cannot be checked`,
      });
  }
  const before = await findAllMarkers(root, measured, dirs, {
    hub: base,
    codeAt: async (dir) => bases.get(dir),
  });
  const after = await findAllMarkers(root, measured, dirs);
  const diff = await git(root, ["diff", "-U0", base, "--", ...dirs.map((d) => `${d}/*.md`)]);
  return [...unmeasured, ...checkFixMarkers(before, after), ...checkFixCatalog(diff)];
}

/**
 * Where each code repository's markers are read: a work's own
 * mounted checkout, on its work branch, as it is; otherwise — not mounted
 * here, or a checkout on its default branch that is never pulled — the
 * repository as merged, at its origin's default branch.
 */
async function codeSources(
  root: string,
  config: Config,
  ws: Workspace | undefined,
): Promise<CodeSource[]> {
  const out: CodeSource[] = [];
  const seen = new Set<string>();
  for (const c of resolveComponents(config)) {
    if (!c.code || seen.has(c.code.dir)) continue;
    seen.add(c.code.dir);
    const { dir, repo } = c.code;
    const mounted = join(root, dir);
    let path = mounted;
    if (existsSync(join(mounted, ".git"))) {
      const branch = await git(mounted, ["symbolic-ref", "--quiet", "--short", "HEAD"]).catch(
        () => "",
      );
      const own = await originDefaultBranch(mounted);
      if (branch !== "" && branch !== own) {
        out.push({ dir, path: mounted });
        continue;
      }
    } else {
      try {
        path = ws ? ws.checkout(repo).main : mounted;
      } catch {
        continue; // not cloned: nothing to read
      }
      if (!existsSync(join(path, ".git"))) continue;
    }
    const own = await originDefaultBranch(path);
    if (!own) {
      out.push({ dir, path });
      continue;
    }
    await git(path, [
      "fetch",
      "--quiet",
      "origin",
      `+refs/heads/${own}:refs/remotes/origin/${own}`,
    ]).catch(() => "");
    out.push({ dir, path, ref: `refs/remotes/origin/${own}` });
  }
  return out;
}

/** Where code in repositories of its own is mounted in the hub's tree. */
function codeDirs(config: Config): string[] {
  return [...new Set(resolveComponents(config).flatMap((c) => (c.code ? [c.code.dir] : [])))];
}

/** The repository this checkout is, for its catalog; the hub when it cannot tell. */
async function repoHere(io: Io, root: string, config: Config): Promise<string> {
  const ws = await workspace({ ...io, cwd: root }).catch(() => undefined);
  return ws?.here.slug ?? (await identifyRepo(root, config)) ?? config.hub;
}

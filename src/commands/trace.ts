import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { checkAdrs } from "../adr.js";
import { behaviorDirs, loadCatalog, renderIndex } from "../catalog.js";
import {
  checkCatalog,
  checkIndexes,
  checkModels,
  checkOrphans,
  checkPlaceholders,
  checkStrayCatalog,
  type Problem,
} from "../check.js";
import { type Config, epicPath, loadConfig, resolveComponents } from "../config.js";
import { parseEntries } from "../core/entries.js";
import { assertSupported, parseEpicDoc, specsWithoutGoal } from "../core/epic-doc.js";
import { parseRunbook } from "../core/runbook-doc.js";
import { checkProfile, E2E_PROFILE } from "../e2e.js";
import { git, originDefaultBranch } from "../git.js";
import type { Io } from "../io.js";
import { repoRoot } from "../repo.js";
import { writeInside } from "../safe-write.js";
import { buildTrace, type CodeSource, findAllMarkers, type Marker, readReports } from "../trace.js";
import { fsTree, gitTree } from "../tree.js";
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
    ...(await checkModels(root, areas, config, repo)),
    ...(await checkPlaceholders(root, areas)),
    ...(await checkEpics(root, config)),
    ...(await checkRunbooks(root, config)),
    ...(await checkEpicRefs(root, config, t.epicRefs)),
    ...(await checkAdrs(root, config.paths.adr)),
    ...(await checkE2eProfile(root, config)),
  ];
  const errors = problems.filter((p) => p.severity !== "warning");
  if (opts.json) io.out(JSON.stringify({ ok: errors.length === 0, problems }));
  else if (problems.length === 0) io.out("No problems found.");
  else
    for (const p of problems)
      io.out(
        `${p.severity === "warning" ? "warning: " : ""}${p.file}${p.line ? `:${p.line}` : ""}: ${p.message}`,
      );
  return errors.length === 0 ? 0 : 1;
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

/** Every epic of the hub: its document reads, and its specs are of configured components. */
async function checkEpics(root: string, config: Config): Promise<Problem[]> {
  const { epics } = config.paths;
  // Outside the hub, the epics are copies of the hub's agreed ones: checked in the hub.
  if (!existsSync(join(root, epics)) || (await hubEpics(root, config))) return [];
  const components = resolveComponents(config).map((c) => c.name);
  const here = fsTree(root);
  const problems: Problem[] = [];
  for (const id of (await here.dirs(epics)).sort()) {
    const path = epicPath(config.paths, id);
    const text = await here.read(path);
    if (text === undefined) {
      // A catalog keeps only its notes here: it has no epic.
      const inside = [
        ...(await here.dirs(`${epics}/${id}`)),
        ...(await here.list(`${epics}/${id}`)),
      ];
      if (inside.length > 0 && inside.every((n) => n === "notes")) continue;
      problems.push({ file: `${epics}/${id}`, message: "no epic.md: an epic's folder holds it" });
      continue;
    }
    try {
      const doc = parseEpicDoc(text, path);
      assertSupported(doc);
      if (doc.id !== id)
        problems.push({ file: path, message: `id is ${doc.id}, but the folder is ${id}` });
      for (const s of doc.specs)
        if (!components.includes(s.component))
          problems.push({
            file: path,
            message: `spec ${s.id}: ${s.component} is not a configured component`,
          });
      if (text.includes("{{"))
        problems.push({ file: path, message: "template placeholder left ({{…}})" });
      for (const spec of specsWithoutGoal(doc))
        problems.push({
          file: path,
          severity: "warning",
          message: `spec ${spec} has no goal: say in one line what the user gets from it (gate texts show it)`,
        });
    } catch (error) {
      problems.push({ file: path, message: (error as Error).message.replace(`${path}: `, "") });
    }
  }
  return problems;
}

/** Every runbook of the hub: `<paths.runbooks>/<name>.md`. */
async function checkRunbooks(root: string, config: Config): Promise<Problem[]> {
  const { runbooks } = config.paths;
  if (!existsSync(join(root, runbooks)) || (await hubEpics(root, config))) return [];
  const here = fsTree(root);
  const problems: Problem[] = [];
  for (const f of (await here.list(runbooks)).filter((f) => f.endsWith(".md")).sort()) {
    const path = `${runbooks}/${f}`;
    const text = (await here.read(path)) ?? "";
    try {
      const doc = parseRunbook(text, path);
      if (`${doc.id}.md` !== f)
        problems.push({ file: path, message: `id is ${doc.id}, but the file is ${f}` });
      if (text.includes("{{"))
        problems.push({ file: path, message: "template placeholder left ({{…}})" });
    } catch (error) {
      problems.push({ file: path, message: (error as Error).message.replace(`${path}: `, "") });
    }
  }
  return problems;
}

/**
 * Tests tagged with an epic's goals (`@req <epic>#E1`) before catalog entries exist: the epic and
 * the goal must exist. A repository without the epics directory is not the hub, and cannot tell.
 */
async function checkEpicRefs(root: string, config: Config, refs: Marker[]): Promise<Problem[]> {
  if (refs.length === 0) return [];
  const hub = await hubEpics(root, config);
  if (hub) return checkRefsIn(refs, config, hub);
  if (!existsSync(join(root, config.paths.epics))) return [];
  return checkRefsIn(refs, config, (epicId) => fsTree(root).read(epicPath(config.paths, epicId)));
}

/**
 * Outside the hub, the epics are the hub's agreed ones: its origin's default branch, read through
 * its checkout. Undefined in the hub itself.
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
      epics.set(
        epicId,
        text === undefined
          ? undefined
          : new Set(parseEntries(text, /^[A-Z]+\d+$/).map((e) => e.id)),
      );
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
function _codeDirs(config: Config): string[] {
  return [...new Set(resolveComponents(config).flatMap((c) => (c.code ? [c.code.dir] : [])))];
}

/** The repository this checkout is, for its catalog; the hub when it cannot tell. */
export async function repoHere(io: Io, root: string, config: Config): Promise<string> {
  const ws = await workspace({ ...io, cwd: root }).catch(() => undefined);
  return ws?.here.slug ?? (await identifyRepo(root, config)) ?? config.hub;
}

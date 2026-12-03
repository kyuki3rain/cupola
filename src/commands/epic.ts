import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { epicPath, loadConfig, pathsAt } from "../config.js";
import { today } from "../day.js";
import { parseFrontMatter } from "../frontmatter.js";
import { git, originDefaultBranch } from "../git.js";
import { codeHost } from "../host/index.js";
import type { Io } from "../io.js";
import { parseRecord } from "../record.js";
import { epicBranchName, epicFront, specNamesOf } from "../spec.js";
import { gitTree } from "../tree.js";
import { assertWorkId, runDir, workBranchName } from "../work.js";
import { epicRepos, mainCheckout, type RepoCheckout, workspace } from "../workspace.js";
import { fileCases } from "./run.js";
import { fixSpecsOf, workTree } from "./status.js";
import { trackerOf } from "./work.js";

async function fetchBranch(root: string, branch: string): Promise<boolean> {
  try {
    await git(root, ["ls-remote", "--exit-code", "--heads", "origin", `refs/heads/${branch}`]);
  } catch (error) {
    if ((error as { code?: number }).code === 2) return false;
    throw new Error(`cannot reach origin to look for ${branch}; try again when it is reachable`);
  }
  await git(root, [
    "fetch",
    "--quiet",
    "origin",
    `+refs/heads/${branch}:refs/remotes/origin/${branch}`,
  ]);
  return true;
}

/** The agreed epic, read from origin's default branch, and that branch's name. */
async function agreedEpic(root: string, id: string) {
  assertWorkId(id);
  const base = await originDefaultBranch(root);
  if (!base) throw new Error("cannot tell origin's default branch, where agreed epics are");
  await fetchBranch(root, base);
  const path = epicPath(await pathsAt(root), id);
  const raw = await gitTree(root, `refs/remotes/origin/${base}`).read(path);
  if (raw === undefined)
    throw new Error(`${path} is not on origin's ${base}: the epic is not agreed`);
  return { base, ...epicFront(path, raw) };
}

/**
 * `cupola epic branch <epic>`: the epic branch `epic/<id>` of an agreed epic
 * with two or more specs, created from origin's default branch
 * and pushed when it does not exist yet. Running it again changes nothing.
 */
export async function epicBranch(io: Io, id: string, opts: { json: boolean }): Promise<number> {
  const { hub, repos } = await epicPlaces(io, id);
  const { front } = await agreedEpic(hub, id);
  if (front.specs.length < 2) {
    throw new Error(`${id} has one spec: it runs on its spec's branch, without an epic branch`);
  }
  const branch = epicBranchName(id);
  // One epic branch per repository the epic touches, the hub's included.
  // The repositories are independent: each is reached at once, not one after another.
  const settled = await Promise.allSettled(
    repos.map(async (repo) => {
      const base = await originDefaultBranch(repo.main);
      if (!base) throw new Error(`cannot tell origin's default branch of ${repo.slug}`);
      // Within one repository, one fetch at a time: two at once contend for its refs.
      await fetchBranch(repo.main, base);
      const exists = await fetchBranch(repo.main, branch);
      if (!exists) {
        await git(repo.main, [
          "push",
          "--quiet",
          "origin",
          `refs/remotes/origin/${base}:refs/heads/${branch}`,
        ]);
        await fetchBranch(repo.main, branch);
      }
      return { repo: repo.slug, created: !exists };
    }),
  );
  // Every repository is tried; then every failure is told, not only the first.
  const failed = settled.flatMap((r, i) =>
    r.status === "rejected"
      ? [`${repos[i]?.slug}: ${r.reason instanceof Error ? r.reason.message : String(r.reason)}`]
      : [],
  );
  if (failed.length > 0) throw new Error(failed.join("\n"));
  const branches = settled.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
  const created = branches.some((b) => b.created);
  const result = {
    epic: id,
    branch,
    created,
    ...(repos.length > 1 ? { branches } : {}),
  };
  io.out(opts.json ? JSON.stringify(result) : `${branch}${created ? " (created)" : ""}`);
  return 0;
}

/** The hub's checkout and the repositories an epic touches. */
async function epicPlaces(io: Io, id: string): Promise<{ hub: string; repos: RepoCheckout[] }> {
  // Checked here, not only in agreedEpic, whose failure below is taken as "not agreed".
  assertWorkId(id);
  const ws = await workspace(io);
  const hub = ws.here.isHub ? ws.root : ws.hub.main;
  if (ws.repos.length === 1) return { hub, repos: [{ ...ws.hub, main: ws.root }] };
  const { front } = await agreedEpic(hub, id).catch(async () => {
    // Not agreed: an abort of a draft touches the hub alone.
    return { front: { specs: [] as { component: string }[] } };
  });
  return {
    hub,
    repos: epicRepos(
      ws,
      front.specs.map((s) => s.component),
    ),
  };
}

/**
 * `cupola epic sync <epic>`: merges origin's default branch into the epic
 * branch (after every release and fix), in a worktree of its
 * own. On a conflict the worktree is left with the merge in progress, for the
 * AI to resolve, commit, and push; nothing is pushed until then.
 */
export async function epicSync(io: Io, id: string, opts: { json: boolean }): Promise<number> {
  const { repos } = await epicPlaces(io, id);
  // Each repository's epic branch takes in its own default branch; the first conflict stops.
  let merged = false;
  for (const repo of repos) {
    const lines: string[] = [];
    const code = await syncOne({ ...io, out: (l) => lines.push(l) }, repo.main, id, { json: true });
    const r = JSON.parse(lines.join("\n")) as { merged: boolean; conflicts: string[] };
    merged ||= r.merged;
    if (code !== 0 || r.conflicts.length > 0) {
      const result = { ...r, ...(repos.length > 1 ? { repo: repo.slug } : {}) };
      io.out(
        opts.json ? JSON.stringify(result) : `conflicts in ${repo.slug}: ${r.conflicts.join(", ")}`,
      );
      return 1;
    }
  }
  const branch = epicBranchName(id);
  io.out(
    opts.json
      ? JSON.stringify({ epic: id, branch, merged, conflicts: [] })
      : merged
        ? `merged into ${branch}`
        : `${branch} is up to date`,
  );
  return 0;
}

/** Merges one repository's default branch into its epic branch. */
async function syncOne(io: Io, root: string, id: string, opts: { json: boolean }): Promise<number> {
  const base = await originDefaultBranch(root);
  if (!base) throw new Error(`cannot tell origin's default branch in ${root}`);
  await fetchBranch(root, base);
  const branch = epicBranchName(id);
  if (!(await fetchBranch(root, branch))) throw new Error(`${branch} is not on origin`);
  const remoteBase = `refs/remotes/origin/${base}`;
  const remoteEpic = `refs/remotes/origin/${branch}`;
  const out = (r: object, text: string) => io.out(opts.json ? JSON.stringify(r) : text);
  try {
    await git(root, ["merge-base", "--is-ancestor", remoteBase, remoteEpic]);
    out({ epic: id, branch, merged: false, conflicts: [] }, `${branch} already has ${base}`);
    return 0;
  } catch {
    // behind: merge below
  }
  const main = await mainCheckout(root);
  const path = join(dirname(main), `${basename(main)}.worktrees`, `epic-${id}-sync`);
  if (existsSync(path)) {
    throw new Error(
      `${path} exists: an earlier sync stopped on a conflict. Resolve it there, commit, push to ${branch}, remove the worktree, and run this again`,
    );
  }
  await git(main, ["worktree", "add", "--quiet", "--detach", path, remoteEpic]);
  // Never hides the error that made the sync stop.
  const drop = () => git(main, ["worktree", "remove", "--force", path]).catch(() => "");
  try {
    await git(path, ["merge", "--quiet", "--no-edit", `origin/${base}`]);
  } catch (error) {
    const conflicts = (await git(path, ["diff", "--name-only", "--diff-filter=U"]))
      .split("\n")
      .filter(Boolean);
    if (conflicts.length === 0) {
      // Not a conflict: nothing is left behind for a later sync to trip on.
      await drop();
      throw error;
    }
    out(
      { epic: id, branch, merged: false, conflicts, path },
      `conflicts merging ${base} into ${branch} in ${path}: ${conflicts.join(", ")}`,
    );
    return 1;
  }
  try {
    await git(path, ["push", "--quiet", "origin", `HEAD:refs/heads/${branch}`]);
  } finally {
    // Pushed, or refused (a spec merged into the epic branch meanwhile): run again either way.
    await drop();
  }
  await fetchBranch(root, branch);
  out({ epic: id, branch, merged: true, conflicts: [] }, `merged ${base} into ${branch}`);
  return 0;
}

/** The Log marker of an epic aborted after its start, on each of its cases (its status derives from it). */
export function abortedMarker(epic: string): string {
  return `<!-- cupola:aborted ${JSON.stringify({ epic })} -->`;
}

/** Whether a case's text records the epic as aborted. */
export function recordsAbort(caseText: string, epic: string): boolean {
  for (const m of caseText.matchAll(/<!--\s*cupola:aborted\s+(\{.*?\})\s*-->/g)) {
    try {
      if ((JSON.parse(m[1] ?? "{}") as { epic?: unknown }).epic === epic) return true;
    } catch {
      // a marker edited by hand names nothing
    }
  }
  return false;
}

/**
 * `cupola epic abort <epic> --body-file <reason>`: carries out an abort a
 * human decided. Every open change of the epic is closed — its
 * `epic` change, its specs' and fix specs', its release — with their branches
 * kept for reference; an agreed epic's cases record the abort and its reason.
 * Running it again changes nothing more.
 */
export async function epicAbort(
  io: Io,
  id: string,
  opts: { json: boolean; bodyFile?: string | undefined },
): Promise<number> {
  if (!opts.bodyFile) throw new Error("give the reason, one line: --body-file <file>");
  const reason = (await readFile(resolve(io.cwd, opts.bodyFile), "utf8")).trim();
  if (reason === "" || reason.includes("\n")) throw new Error("the reason is one line");
  assertWorkId(id);
  const { hub: root, repos } = await epicPlaces(io, id);
  const base = await originDefaultBranch(root);
  if (base) await fetchBranch(root, base);
  const path = epicPath(await pathsAt(root), id);
  const agreedText = base
    ? await gitTree(root, `refs/remotes/origin/${base}`).read(path)
    : undefined;
  let text = agreedText;
  if (text === undefined && (await fetchBranch(root, workBranchName(id)))) {
    text = await gitTree(root, `refs/remotes/origin/${workBranchName(id)}`).read(path);
  }
  if (text === undefined) throw new Error(`no epic ${id}: no ${path} agreed or drafted`);
  const { front } = epicFront(path, text);

  // The `system` change of an only spec outside the hub goes with them.
  const branches = [workBranchName(id), epicBranchName(id), workBranchName(`${id}-system`)];
  const names = specNamesOf(id, front.specs).map((s) => s.name);
  // Fix specs are matched by their document: another epic's name may start the same way.
  names.push(...(await fixSpecsOf(root, await loadConfig(root), id, names)));
  branches.push(...names.map(workBranchName));

  // What the runs split off is filed either way; Cupola issue drafts are
  // listed for a human. Only runs that did not reach their gate still hold drafts.
  const drafts: string[] = [];
  const cupolaIssues: string[] = [];
  for (const [work, branch] of [
    ...names.map((n) => [n, workBranchName(n)] as const),
    [id, epicBranchName(id)] as const,
  ]) {
    // A spec's run is in its component's repository: the first that has its branch.
    let raw: string | undefined;
    let tree: Awaited<ReturnType<typeof workTree>>["tree"] | undefined;
    for (const repo of repos) {
      const t = (await workTree(repo.main, branch)).tree;
      raw = await t.read(`${runDir(work)}/record.json`);
      if (raw !== undefined) {
        tree = t;
        break;
      }
    }
    if (raw === undefined || !tree) continue;
    for (const d of parseRecord(raw).drafts) {
      const path = `${runDir(work)}/drafts/${d}`;
      const text = await tree.read(path);
      if (text === undefined) continue;
      if (parseFrontMatter(text).data.kind === "case") drafts.push(text);
      else cupolaIssues.push(`${path} on ${branch}`);
    }
  }
  const filed = (await fileCases(io, drafts)).map((c) => c.id);

  const comment = `Aborted: ${reason}\n\nThe branch is kept for reference.`;
  const closed: string[] = [];
  // Every repository the epic touches: its epic branch's change and its specs'.
  for (const repo of repos) {
    const host = (io.host ?? codeHost)(repo.main);
    for (const branch of branches) {
      const change = await host.findChange(branch);
      if (change?.state !== "open") continue;
      await host.closeChange(change.number, comment);
      closed.push(change.url);
    }
  }

  const logged: string[] = [];
  if (agreedText !== undefined) {
    const tracker = await trackerOf(io);
    const day = await today(io);
    for (const c of front.cases) {
      const shown = await tracker.show(c);
      if (!shown || recordsAbort(shown.text, id)) continue;
      await tracker.log(c, `${day} epic ${id} aborted: ${reason} ${abortedMarker(id)}`);
      logged.push(c);
    }
  }
  const result = { epic: id, closed, logged, filed, cupolaIssues };
  io.out(
    opts.json
      ? JSON.stringify(result)
      : `aborted ${id}: closed ${closed.length} changes, logged on ${logged.join(", ") || "no case"}`,
  );
  return 0;
}

import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { codeChanges, epicBaseOf, mountsIn, workComponents } from "../code.js";
import { epicPath, loadConfig } from "../config.js";
import { byReviewer, trusted } from "../feedback.js";
import { git, originDefaultBranch, workBranch } from "../git.js";
import { type Author, type Change, type CodeHost, MergedOnHost } from "../host/host.js";
import { codeHost } from "../host/index.js";
import type { Io } from "../io.js";
import { releaseBody, releaseChanges, releasesOf } from "../release.js";
import { repoRoot } from "../repo.js";
import { epicBranchName, epicFront, readBlock } from "../spec.js";
import { fsTree } from "../tree.js";
import { findSpecDocument, runsOn, workBranchName } from "../work.js";
import type { Workspace } from "../workspace.js";
import { workspace } from "../workspace.js";
import { snapshotEpic } from "./revision.js";

export interface ChangeOptions {
  json: boolean;
  since?: string | undefined;
  wait?: string | undefined;
  feedback?: string | undefined;
  settle?: boolean;
  title?: string | undefined;
  bodyFile?: string | undefined;
  base?: string | undefined;
  /** Open the change ready, not as a draft: an `epic` change is read at the start gate as soon as it is open. */
  ready?: boolean;
  /** `change merge`: the epic's release (its `epic/<id>` branches), not its own change. */
  release?: boolean;
}

/** A change description must be finished: no template placeholders left. */
export async function readBody(cwd: string, file: string): Promise<string> {
  const body = await readFile(resolve(cwd, file), "utf8");
  if (body.includes("{{")) throw new Error(`${file} still has template placeholders ({{…}})`);
  return body;
}

/**
 * `cupola change open <work> --title <t> --body-file <f> [--base <b>]`: pushes
 * the work's branch and opens its change as a draft, so that it is visible at
 * once. Opening again returns the open change.
 */
export async function changeOpen(io: Io, id: string, opts: ChangeOptions): Promise<number> {
  const root = await repoRoot(io.cwd);
  const branch = await workBranch(root);
  if (!runsOn(branch, id)) {
    throw new Error(`${id} is on ${workBranchName(id)}, but this checkout is on ${branch}`);
  }
  const host = (io.host ?? codeHost)(root);
  const existing = await host.findChange(branch);
  const onEpic = branch === epicBranchName(id);
  // The workspace is read only where it matters: an epic's release, or code kept apart.
  const ws0 =
    onEpic || (await loadConfig(root)).documents === "hub" ? await workspace(io) : undefined;
  // An epic's release across repositories goes on below: some of its changes may be missing.
  const fanOut = onEpic && (ws0?.repos.length ?? 1) > 1;
  // With every document in the hub, the code is a change of its own in its repository.
  const codes = onEpic || !ws0 ? [] : await codeOf(io, ws0, root, id, branch);
  if (existing?.state === "open" && !fanOut && codes.every((c) => c.change?.state === "open")) {
    io.out(opts.json ? JSON.stringify(withCode(existing, codes)) : existing.url);
    return 0;
  }
  if (existing?.state === "open" && !fanOut && ws0) {
    const opened = await openCodeChanges(io, ws0, root, id, branch, {
      title: opts.title ?? `Code: ${id}`,
      hub: existing,
      ready: opts.ready === true,
      base: opts.base,
    });
    io.out(opts.json ? JSON.stringify(withCode(existing, opened)) : existing.url);
    return 0;
  }
  if (!opts.title || !opts.bodyFile) throw new Error("give --title and --body-file");
  // Outside the hub, the spec's epic (which says its base) is the hub's: copied in first.
  await snapshotOwnEpic(io, root, id);
  const body = await readBody(io.cwd, opts.bodyFile);
  const base = opts.base ?? (await epicBaseOf(root, id)) ?? (await originDefaultBranch(root));
  if (!base) throw new Error("cannot tell origin's default branch; name it with --base <branch>");
  try {
    await git(root, ["push", "--quiet", "-u", "origin", `HEAD:refs/heads/${branch}`]);
  } catch (error) {
    const lines = ((error as { stderr?: string }).stderr ?? "").split("\n").map((l) => l.trim());
    const reason = lines.filter((l) => /^(!|error:|fatal:)/.test(l)).join("; ") || "unknown reason";
    throw new Error(
      `could not push ${branch} (${reason}); pull origin ${branch} first if it moved on`,
    );
  }
  // An epic's release across repositories: one change per repository, in merge order.
  if (onEpic && ws0) {
    const ws = ws0;
    if (ws.repos.length > 1) {
      const path = epicPath(ws.config.paths, id);
      const raw = await fsTree(root).read(path);
      if (raw === undefined) throw new Error(`${path} is not on ${branch}`);
      const releases = releasesOf(ws, epicFront(path, raw).front.specs);
      const opened: { repo: string; order: number; of: number; change: Change }[] = [];
      for (const r of releases) {
        const there = ws.host(io, r.repo.slug);
        const found = await there.findChange(branch);
        const repoBase = r.repo.isHub ? base : await originDefaultBranch(r.repo.main);
        if (!repoBase) throw new Error(`cannot tell origin's default branch of ${r.repo.slug}`);
        // Open or merged already: kept (a release merged before a retry is not opened again).
        const change =
          found && found.state !== "closed"
            ? found
            : await there.openChange({
                branch,
                base: repoBase,
                title: opts.title,
                body: releaseBody(body, r, releases),
                draft: !opts.ready,
              });
        opened.push({ repo: r.repo.slug, order: r.order, of: r.of, change });
      }
      const hubChange = opened.find((o) => o.repo === ws.hub.slug)?.change ?? opened[0]?.change;
      io.out(
        opts.json
          ? JSON.stringify({ ...hubChange, releases: opened })
          : opened.map((o) => `${o.order}/${o.of} ${o.repo}: ${o.change.url}`).join("\n"),
      );
      return 0;
    }
  }
  const open = (draft: boolean) =>
    host.openChange({ branch, base, title: opts.title ?? "", body, draft });
  let change: Change;
  if (existing?.state === "open") change = existing;
  else {
    try {
      change = await open(!opts.ready);
    } catch (error) {
      // An epic's change is a draft only while cards are open, at best: where the host
      // cannot open drafts, it opens ready.
      if (opts.ready || !(await isEpic(root, id))) throw error;
      change = await open(false);
    }
  }
  const opened = ws0
    ? await openCodeChanges(io, ws0, root, id, branch, {
        title: opts.title,
        hub: change,
        ready: opts.ready === true,
        base: opts.base,
      })
    : [];
  io.out(opts.json ? JSON.stringify(withCode(change, opened)) : change.url);
  return 0;
}

/** A work item's code changes, one per code repository its worktree mounts. */
async function codeOf(io: Io, ws: Workspace, root: string, id: string, branch: string) {
  if (ws.config.documents !== "hub") return [];
  const { components } = await workComponents(ws, root, id, branch);
  return codeChanges(io, ws, branch, components);
}

/** The code changes of the work this checkout runs; the workspace is read only when they can exist. */
async function codeOfHere(io: Io, root: string, id: string, branch: string) {
  if ((await loadConfig(root)).documents !== "hub") return [];
  return codeOf(io, await workspace(io), root, id, branch);
}

/** A hub change with its code changes, as `change open` and `change show` print it. */
function withCode(
  change: Change,
  codes: { slug: string; change: Change | undefined }[],
): Change & { code?: { repo: string; change: Change | null }[] } {
  return codes.length === 0
    ? change
    : { ...change, code: codes.map((c) => ({ repo: c.slug, change: c.change ?? null })) };
}

/** The description of a code change: what it is, where its documents are, and the hub's description. */
export function codeBody(id: string, hubUrl: string, described?: string): string {
  return [
    `<!-- cupola:change ${JSON.stringify({ kind: "code", work: id, method: 1 })} -->`,
    `The code and tests of \`${id}\`. Its documents and record are in ${hubUrl}: the two are merged together, this one first.`,
    // The hub's description without its own marker: a change carries one marker, its own.
    ...(described
      ? ["", described.replace(/^\s*<!--\s*cupola:change\s+\{.*?\}\s*-->\s*\n?/, "").trim()]
      : []),
    "",
  ].join("\n");
}

/**
 * Pushes the branch of each code repository the work's worktree mounts and
 * opens its change, against the same base as the hub's change: the epic
 * branch, or its own default branch. A branch with nothing on it yet is not a
 * change: it is opened when it has commits (`change open` again, or the run's
 * finish). Returns every code change there is.
 */
export async function openCodeChanges(
  io: Io,
  ws: Workspace,
  root: string,
  id: string,
  branch: string,
  opts: { title: string; hub: Change; ready: boolean; base?: string | undefined },
): Promise<{ slug: string; host: CodeHost; change: Change | undefined }[]> {
  if (ws.config.documents !== "hub") return [];
  const { components, base: epicBase } = await workComponents(ws, root, id, branch);
  const out: { slug: string; host: CodeHost; change: Change | undefined }[] = [];
  for (const m of mountsIn(ws, root, components)) {
    const there = ws.host(io, m.slug);
    const found = await there.findChange(branch);
    const base = opts.base ?? epicBase ?? (await originDefaultBranch(m.main));
    if (!base) throw new Error(`cannot tell origin's default branch of ${m.slug}`);
    await git(m.path, [
      "fetch",
      "--quiet",
      "origin",
      `+refs/heads/${base}:refs/remotes/origin/${base}`,
    ]);
    // Merged already: a squash merge leaves HEAD looking ahead, and nothing is pushed again.
    if (found?.state === "merged") {
      out.push({ slug: m.slug, host: there, change: found });
      continue;
    }
    const ahead = await git(m.path, ["rev-list", "--count", `refs/remotes/origin/${base}..HEAD`]);
    // What is committed there is pushed, so that its change holds it.
    if (ahead !== "0") {
      try {
        await git(m.path, ["push", "--quiet", "-u", "origin", `HEAD:refs/heads/${branch}`]);
      } catch (error) {
        const lines = ((error as { stderr?: string }).stderr ?? "")
          .split("\n")
          .map((l) => l.trim());
        const reason =
          lines.filter((l) => /^(!|error:|fatal:)/.test(l)).join("; ") || "unknown reason";
        throw new Error(
          `could not push ${branch} of ${m.slug} (${reason}); pull origin ${branch} there first if it moved on`,
        );
      }
    }
    if (found && found.state !== "closed") {
      out.push({ slug: m.slug, host: there, change: found });
      continue;
    }
    if (ahead === "0") {
      out.push({ slug: m.slug, host: there, change: undefined });
      continue;
    }
    const change = await there.openChange({
      branch,
      base,
      title: opts.title,
      body: codeBody(id, opts.hub.url),
      draft: !opts.ready,
    });
    out.push({ slug: m.slug, host: there, change });
  }
  return out;
}

/**
 * The branch whose change a command means: on an epic's own branch, the epic's
 * release; anywhere else, the work's own branch.
 */
async function changeBranch(root: string, id: string): Promise<string> {
  try {
    if ((await workBranch(root)) === epicBranchName(id)) return epicBranchName(id);
  } catch {
    // the default branch, or detached: the work's own branch
  }
  return workBranchName(id);
}

/**
 * `cupola change show <work>`: the work item's change, or null. For a person,
 * it reads as the change: its title, state, where it is, its code changes, and
 * its description, which on a host without pages is nowhere else to read.
 * With `--release`, the epic's release changes, whichever branch is checked out.
 */
export async function changeShow(io: Io, id: string, opts: ChangeOptions): Promise<number> {
  const root = await repoRoot(io.cwd);
  if (opts.release) return releaseShow(io, root, id, opts);
  const host = (io.host ?? codeHost)(root);
  const branch = await changeBranch(root, id);
  const change = await host.findChange(branch);
  const codes = change ? await codeOfHere(io, root, id, branch) : [];
  // The description too: after the merge it is where the run's account of the work lives.
  const body = change ? await host.body(change.number) : undefined;
  if (opts.json) {
    io.out(JSON.stringify(change ? { ...withCode(change, codes), body } : null));
    return 0;
  }
  if (!change) {
    io.out(`${id} has no change`);
    return 0;
  }
  io.out(
    readable(
      change,
      `the change of ${id}`,
      codes.map((c) =>
        c.change
          ? `code in ${c.slug}, ${stateOf(c.change)}: ${c.change.url}`
          : `code in ${c.slug}: no change yet`,
      ),
      body,
    ),
  );
  return 0;
}

/** `cupola change show <epic> --release`: each release change, in merge order, with its description. */
async function releaseShow(io: Io, root: string, id: string, opts: ChangeOptions) {
  const ws = await workspace(io);
  const items =
    ws.repos.length > 1
      ? await epicReleases(io, ws, id)
      : await (async () => {
          const host = (io.host ?? codeHost)(root);
          const change = await host.findChange(epicBranchName(id));
          return change ? [{ repo: ws.here.slug, host, change }] : [];
        })();
  const shown = [];
  for (const it of items)
    shown.push({ repo: it.repo, change: it.change, body: await it.host.body(it.change.number) });
  if (opts.json) {
    io.out(JSON.stringify(shown.map((s) => ({ repo: s.repo, ...s.change, body: s.body }))));
    return 0;
  }
  io.out(
    shown.length === 0
      ? `${id} has no release change`
      : shown
          .map((s, i) =>
            readable(
              s.change,
              `the release of ${id}`,
              [`release ${i + 1} of ${shown.length}, in ${s.repo}`],
              s.body,
            ),
          )
          .join("\n\n"),
  );
  return 0;
}

/** A change as a person reads it: title, state and name, more lines, then its description. */
function readable(change: Change, untitled: string, more: string[], body: string | undefined) {
  return [
    change.title || untitled,
    `${stateOf(change)}: ${change.url}`,
    ...more,
    "",
    body?.trim() || "(no description)",
  ].join("\n");
}

/** An epic's release changes across the workspace's repositories, in merge order: those opened. */
async function epicReleases(
  io: Io,
  ws: Workspace,
  id: string,
): Promise<{ repo: string; host: CodeHost; change: Change }[]> {
  const branch = epicBranchName(id);
  const path = epicPath(ws.config.paths, id);
  const raw =
    (await git(ws.hub.main, ["show", `refs/remotes/origin/${branch}:${path}`]).catch(
      () => undefined,
    )) ?? (await fsTree(ws.hub.main).read(path));
  if (raw === undefined) throw new Error(`${path} is not on ${branch}`);
  const releases = await releaseChanges(
    io,
    ws,
    id,
    releasesOf(ws, epicFront(path, raw).front.specs),
  );
  return releases.flatMap((r) =>
    r.change ? [{ repo: r.repo.slug, host: r.host, change: r.change }] : [],
  );
}

/** A change's state as a person reads it. */
function stateOf(change: Change): string {
  return change.state === "open" && change.draft ? "draft" : change.state;
}

/**
 * `cupola change merge <work> [--release]`: a person merges the work's ready
 * changes that are on a host without a merge of its own (a git host), each as
 * one commit on its base, in the order they go in: code before the hub, a
 * release in its merge order. It stops at the first change that is merged on
 * its host, saying so; run again once that one is merged. No skill runs it.
 */
export async function changeMerge(io: Io, id: string, opts: ChangeOptions): Promise<number> {
  const root = await repoRoot(io.cwd);
  const branch = opts.release ? epicBranchName(id) : await changeBranch(root, id);
  type Item = { repo: string; host: CodeHost; change: Change };
  let items: Item[];
  const config = await loadConfig(root);
  const ws =
    config.documents === "hub" || branch === epicBranchName(id) ? await workspace(io) : undefined;
  if (branch === epicBranchName(id) && ws && ws.repos.length > 1) {
    items = await epicReleases(io, ws, id);
  } else {
    const host = (io.host ?? codeHost)(root);
    const change = await host.findChange(branch);
    if (!change) throw new Error(`${id} has no change`);
    const codes = ws ? await codeOf(io, ws, root, id, branch) : [];
    items = [
      ...codes.flatMap((c) => (c.change ? [{ repo: c.slug, host: c.host, change: c.change }] : [])),
      { repo: ws?.here.slug ?? "", host, change },
    ];
  }
  const done: string[] = [];
  let waiting: string | undefined;
  for (const it of items) {
    if (it.change.state === "merged") continue;
    if (it.change.state === "closed") throw new Error(`${it.change.url} is closed`);
    if (!it.host.merge) {
      waiting = it.change.url;
      break;
    }
    try {
      await it.host.merge(it.change.number);
    } catch (error) {
      if (error instanceof MergedOnHost) {
        waiting = it.change.url;
        break;
      }
      throw error;
    }
    done.push(it.change.url);
  }
  if (opts.json)
    io.out(JSON.stringify({ merged: done, ...(waiting ? { merge_on_host: waiting } : {}) }));
  else {
    const lines = done.map((u) => `merged ${u}`);
    if (waiting) lines.push(`merge ${waiting} on its host, then run this again`);
    io.out(lines.length > 0 ? lines.join("\n") : `every change of ${id} is merged`);
  }
  return 0;
}

/**
 * The work's open changes: the hub's, and with every document in the hub its
 * open code changes. One that is merged or closed is left out, so
 * a command interrupted halfway, or a change a human merged first, still
 * reaches the others. `change` is the hub's change, whatever its state.
 */
export async function openChangeOf(io: Io, id: string) {
  const root = await repoRoot(io.cwd);
  const host = (io.host ?? codeHost)(root);
  const branch = await changeBranch(root, id);
  const change = await host.findChange(branch);
  if (!change) throw new Error(`${id} has no open change`);
  const codes = await codeOfHere(io, root, id, branch);
  const all = [
    ...(change.state === "open" ? [{ host, change, repo: undefined as string | undefined }] : []),
    ...codes.flatMap((c) =>
      c.change?.state === "open" ? [{ host: c.host, change: c.change, repo: c.slug }] : [],
    ),
  ];
  if (all.length === 0) throw new Error(`${id} has no open change`);
  return { root, host, change, all, codes };
}

const sleep = (io: Io, ms: number) =>
  (io.sleep ?? ((t) => new Promise((r) => setTimeout(r, t))))(ms);
const POLL_MS = 15_000;
/** How long `checks --wait` waits for CI to report at all, before taking "none" as the answer. */
const NONE_GRACE_MS = 120_000;

function seconds(value: string | undefined): number {
  if (value === undefined) return 0;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) throw new Error(`--wait takes seconds, not ${value}`);
  return n;
}

/** Whether the work is an epic: its document is in this checkout. */
async function isEpic(root: string, id: string): Promise<boolean> {
  try {
    return (await fsTree(root).read(epicPath((await loadConfig(root)).paths, id))) !== undefined;
  } catch {
    return false;
  }
}

/** Replaces the description of the work's own change when a file is given. */
async function describeAnew(
  io: Io,
  all: { host: CodeHost; change: Change; repo: string | undefined }[],
  bodyFile: string | undefined,
): Promise<void> {
  if (!bodyFile) return;
  const body = await readBody(io.cwd, bodyFile);
  const own = all.find((c) => c.repo === undefined);
  if (!own) throw new Error("the work's own change is not open: its description cannot change");
  await own.host.setBody(own.change.number, body);
}

/**
 * `cupola change ready <work> [--body-file <f>]`: describes the change anew
 * when a file is given, then marks it ready for its gate — an epic's change
 * once none of its cards is open. Best effort: a host that refuses leaves the
 * change as it is, and the output says so; nothing fails because of it.
 */
export async function changeReady(io: Io, id: string, opts: ChangeOptions): Promise<number> {
  const { change, all } = await openChangeOf(io, id);
  await describeAnew(io, all, opts.bodyFile);
  const skipped: string[] = [];
  for (const c of all) {
    if (!c.change.draft) continue;
    try {
      await c.host.markReady(c.change.number);
    } catch (error) {
      skipped.push(`${c.change.url}: ${(error as Error).message.split("\n")[0]}`);
    }
  }
  const urls = all.map((c) => c.change.url);
  io.out(
    opts.json
      ? JSON.stringify({
          ...change,
          ...(change.state === "open" && skipped.length === 0 ? { draft: false } : {}),
          ready: urls,
          ...(skipped.length > 0 ? { skipped } : {}),
        })
      : [
          `${urls.join(", ")} ${urls.length > 1 ? "are" : "is"} ready`,
          ...skipped.map((s) => `not marked ready (left as it is): ${s}`),
        ].join("\n"),
  );
  return 0;
}

/**
 * `cupola change draft <work> [--body-file <f>]`: turns the change back into a
 * draft, as a No-Go does, describing it anew when a file is given. For an
 * epic's change (kept a draft while cards are open) it is best effort: a host
 * that refuses leaves it as it is.
 */
export async function changeDraft(io: Io, id: string, opts: ChangeOptions): Promise<number> {
  const { root, change, all, codes } = await openChangeOf(io, id);
  // Code merged already cannot take rework: what a No-Go asks goes into a fix of its own.
  const merged = codes.filter((c) => c.change?.state === "merged");
  if (merged.length > 0)
    throw new Error(
      `the code change of ${id} is merged already (${merged.map((c) => c.change?.url).join(", ")}): rework cannot go into it; file a case for a fix instead`,
    );
  await describeAnew(io, all, opts.bodyFile);
  const epic = await isEpic(root, id);
  const skipped: string[] = [];
  for (const c of all) {
    if (c.change.draft) continue;
    try {
      await c.host.markDraft(c.change.number);
    } catch (error) {
      if (!epic) throw error;
      skipped.push(`${c.change.url}: ${(error as Error).message.split("\n")[0]}`);
    }
  }
  const urls = all.map((c) => c.change.url);
  io.out(
    opts.json
      ? JSON.stringify({
          ...change,
          ...(change.state === "open" && skipped.length === 0 ? { draft: true } : {}),
          drafted: urls,
          ...(skipped.length > 0 ? { skipped } : {}),
        })
      : [
          `${urls.join(", ")} ${urls.length > 1 ? "are drafts" : "is a draft"}`,
          ...skipped.map((s) => `not made a draft (left as it is): ${s}`),
        ].join("\n"),
  );
  return 0;
}

/**
 * `cupola change close <work> --body-file <f>`: closes the work's change
 * without merging, its branch kept (a spec a revision drops).
 */
export async function changeClose(io: Io, id: string, opts: ChangeOptions): Promise<number> {
  if (!opts.bodyFile) throw new Error("say why: --body-file <file>");
  const body = await readBody(io.cwd, opts.bodyFile);
  const { change, all } = await openChangeOf(io, id);
  // The code changes first: a retry after a failure halfway still finds the hub's change open.
  for (const c of [...all].reverse()) await c.host.closeChange(c.change.number, body);
  const urls = all.map((c) => c.change.url);
  io.out(
    opts.json
      ? JSON.stringify({
          ...change,
          ...(change.state === "open" ? { state: "closed" } : {}),
          closed: urls,
        })
      : `${urls.join(", ")} ${urls.length > 1 ? "are" : "is"} closed`,
  );
  return 0;
}

/** `cupola change review <work>`: asks the configured host reviewer to review the change. */
export async function changeReview(io: Io, id: string, opts: ChangeOptions): Promise<number> {
  const { root, change, all } = await openChangeOf(io, id);
  const { reviewer } = (await loadConfig(root)).review;
  if (reviewer === "subagent") {
    throw new Error(
      "review.reviewer is subagent: the review phase runs its own agent, not the host's",
    );
  }
  const requestedAt = (io.now?.() ?? new Date()).toISOString();
  for (const c of all) await c.host.requestReview(c.change.number, reviewer);
  io.out(
    opts.json
      ? JSON.stringify({ reviewer, requestedAt })
      : `asked ${reviewer} to review ${change.url}; wait with \`cupola change feedback ${id} --since ${requestedAt} --wait 540\` (repeated while it times out)`,
  );
  return 0;
}

/** Who wrote what was left out, and how much. */
function others(items: { author: string }[]): { author: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const i of items) counts.set(i.author, (counts.get(i.author) ?? 0) + 1);
  return [...counts].map(([author, count]) => ({ author, count }));
}

function time(value: string, flag: string): number {
  const t = Date.parse(value);
  if (Number.isNaN(t)) throw new Error(`${flag} takes a time, not ${value}`);
  return t;
}

/**
 * `cupola change feedback <work> [--since <time>] [--wait <seconds>]`: the
 * review phase's findings — the open feedback the configured reviewer opened,
 * with the replies someone trusted wrote in it — and whether the reviewer has
 * answered since `since`. With `--wait`, polls until it has, or the time is
 * up. What people opened is a reaction, processed at the gate (`cupola
 * reaction`), not here; replies by anyone untrusted are counted under
 * `others`, never shown.
 */
export async function changeFeedback(io: Io, id: string, opts: ChangeOptions): Promise<number> {
  const { root, all } = await openChangeOf(io, id);
  const config = await loadConfig(root);
  const { reviewer } = config.review;
  const ok = (r: Author) => trusted(r, reviewer, config.trust);
  const since = opts.since === undefined ? 0 : time(opts.since, "--since");
  const now = () => (io.now?.() ?? new Date()).getTime();
  const deadline = now() + seconds(opts.wait) * 1000;
  for (;;) {
    const got = await Promise.all(all.map((c) => c.host.feedback(c.change.number, ok)));
    // Each change is reviewed: the reviewer has answered when every one has a review of it since.
    const answered = got.every((g) =>
      g.answers.some((a) => byReviewer(a, reviewer) && Date.parse(a.at) > since),
    );
    const waiting = opts.wait !== undefined && !answered;
    if (!waiting || now() >= deadline) {
      const open = got
        .flatMap((g) => g.feedback)
        .filter((f) => f.open && (!ok(f) || byReviewer(f, reviewer)));
      const shown = open
        .filter((f) => ok(f))
        .map((f) => ({
          id: f.id,
          author: f.author,
          place: f.place,
          body: f.body,
          replies: f.replies.filter(ok).map((r) => ({ author: r.author, body: r.body })),
          answered: f.answered,
        }));
      const left = others([
        ...open.filter((f) => !ok(f)),
        ...open.filter((f) => ok(f)).flatMap((f) => f.replies.filter((r) => !ok(r))),
      ]);
      const result = {
        reviewer,
        answered,
        feedback: shown,
        timedOut: waiting,
        ...(left.length > 0 ? { others: left } : {}),
      };
      if (opts.json) io.out(JSON.stringify(result));
      else {
        io.out(
          `${shown.length} open${answered ? "" : ` (${reviewer} has not answered${waiting ? ", timed out" : ""})`}`,
        );
        for (const f of shown) {
          const where = f.place ? `${f.place.path}:${f.place.line ?? "?"}` : "the change";
          io.out(
            `  ${f.id} ${where} (${f.author})${f.answered ? " answered" : ""} ${f.body.split("\n")[0]}`,
          );
        }
        for (const o of left)
          io.out(`  left out: ${o.count} by ${o.author} (not trusted by the configuration)`);
      }
      return 0;
    }
    await sleep(io, POLL_MS);
  }
}

/**
 * `cupola change answer <work> --feedback <id> --body-file <f> [--settle]`:
 * answers open feedback of the reviewer that `change feedback` shows; with
 * `--settle`, also closes it (fixed, declined, or already answered). Feedback
 * that goes to a human is answered without `--settle`, and stays open. What a
 * person opened is a reaction: `cupola reaction reply` answers it at the gate.
 */
export async function changeAnswer(io: Io, id: string, opts: ChangeOptions): Promise<number> {
  if (!opts.feedback) throw new Error("give the feedback to answer: --feedback <id>");
  if (!opts.bodyFile) throw new Error("give the answer: --body-file <file>");
  const body = await readBody(io.cwd, opts.bodyFile);
  const { root, all } = await openChangeOf(io, id);
  const config = await loadConfig(root);
  const { reviewer } = config.review;
  const ok = (a: Author) => trusted(a, reviewer, config.trust);
  for (const c of all) {
    const item = (await c.host.feedback(c.change.number, ok)).feedback.find(
      (f) => f.id === opts.feedback && f.open && ok(f),
    );
    if (!item) continue;
    if (!byReviewer(item, reviewer)) {
      throw new Error(
        `${item.id} was opened by ${item.author}, not the reviewer: it is a reaction, answered at the gate with \`cupola reaction reply\``,
      );
    }
    await c.host.answer(c.change.number, item.id, body, opts.settle === true);
    io.out(
      opts.json
        ? JSON.stringify({ answered: item.id, settled: opts.settle === true })
        : `answered ${item.id}${opts.settle ? ", settled" : ""}`,
    );
    return 0;
  }
  throw new Error(
    `no open feedback ${opts.feedback} on ${all.map((c) => c.change.url).join(" or ")}`,
  );
}

/**
 * `cupola change checks <work> [--wait <seconds>]`: the change's CI result:
 * pass, fail, pending, or none. With `--wait`, polls while checks are pending.
 */
export async function changeChecks(io: Io, id: string, opts: ChangeOptions): Promise<number> {
  const { all } = await openChangeOf(io, id);
  const now = () => (io.now?.() ?? new Date()).getTime();
  const deadline = now() + seconds(opts.wait) * 1000;
  const started = now();
  // Per change: whether its repository defines no CI, once that has been asked.
  const noCi: (boolean | undefined)[] = all.map(() => undefined);
  for (;;) {
    // A code change's checks count with the hub's: the work passes when every change's do.
    const each = await Promise.all(all.map((c) => c.host.checks(c.change.number)));
    const checks = each.flat();
    const states = each.map((list) =>
      list.length === 0
        ? "none"
        : list.some((c) => c.state === "fail" || c.state === "cancel")
          ? "fail"
          : list.some((c) => c.state === "pending")
            ? "pending"
            : "pass",
    );
    // Right after a push the checks may not have started: "none" is waited on too, and is never a
    // pass.
    // Nothing reported after a short grace is "none" only in a repository that defines no CI;
    // where CI exists, its checks have not started yet, and the wait goes on.
    // Without --wait, at once: a change of a repository with no CI does not count. With it,
    // after the grace: right after a push, checks that exist may not have reported yet.
    if (opts.wait === undefined || now() - started >= NONE_GRACE_MS) {
      for (const [i, st] of states.entries()) {
        if (st === "none" && noCi[i] === undefined) noCi[i] = !(await all[i]?.host.hasCi());
      }
    }
    // A change with no checks counts only when its repository defines no CI.
    const waitedOn = states.filter((st, i) => st !== "none" || noCi[i] !== true);
    const state = states.includes("fail")
      ? "fail"
      : states.includes("pending")
        ? "pending"
        : waitedOn.includes("none") || waitedOn.length === 0
          ? "none"
          : "pass";
    const settled =
      state === "pass" ||
      state === "fail" ||
      (state === "none" && (opts.wait === undefined || waitedOn.length === 0));
    if (settled || now() >= deadline) {
      io.out(
        opts.json
          ? JSON.stringify({ state, checks })
          : `checks: ${state}${state === "none" ? " (no CI has reported; this is not a pass)" : ""}`,
      );
      return 0;
    }
    await sleep(io, POLL_MS);
  }
}

/** Outside the hub, copies a spec's agreed epic into its worktree, if it has one. */
async function snapshotOwnEpic(io: Io, root: string, id: string): Promise<void> {
  const ws = await workspace(io);
  if (ws.here.isHub) return;
  const file = `.kiro/specs/${id}/spec.json`;
  const raw = await fsTree(root).read(file);
  const block = raw === undefined ? undefined : readBlock(file, raw);
  let epic = block?.epic;
  if (!epic) {
    try {
      const doc = await findSpecDocument(fsTree(root), ws.config, id);
      if (doc.kind === "fix-spec" && doc.epic) epic = doc.epic;
    } catch {
      // not a work item with an epic
    }
  }
  if (epic) await snapshotEpic(ws, root, epic);
}

import { readFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { type Config, epicPath } from "../config.js";
import { today } from "../day.js";
import { EpicFront, parseEpic } from "../epic.js";
import {
  arrangedSteps,
  deriveExecution,
  ExecutionFront,
  executionState,
  NEXT_STEP,
  parseExecution,
  RESULT_MARK,
} from "../execution.js";
import { commitPaths, git, originDefaultBranch } from "../git.js";
import { codeHost } from "../host/index.js";
import type { Io } from "../io.js";
import {
  executionPath,
  executionsDir,
  parseRunbook,
  RunbookFront,
  runbookPath,
} from "../runbook.js";
import type { StatusResult } from "../status.js";
import { templatePath } from "../templates.js";
import { gitTree, type Tree } from "../tree.js";
import { isWorkId, MissingWorkError, workBranchName } from "../work.js";
import { workspace } from "../workspace.js";
import { gateReactions, untidy, workStatus, workTree } from "./status.js";
import { trackerOf } from "./work.js";
import { addWorktree, existingWorktree } from "./worktree.js";

export interface ExecutionRef {
  id: string;
  runbook: string;
  n: number;
}

const NUMBERED = /^(.+)-(\d+)$/;

/** Origin's default branch of the hub, fetched: where agreed runbooks and finished executions are. */
async function agreed(root: string): Promise<{ tree: Tree; ref: string }> {
  const base = await originDefaultBranch(root);
  if (!base) return { tree: gitTree(root, "HEAD"), ref: "HEAD" };
  const ref = `refs/remotes/origin/${base}`;
  try {
    await git(root, ["fetch", "--quiet", "origin", `+refs/heads/${base}:${ref}`]);
  } catch {
    // origin unreachable: as last fetched
  }
  return { tree: gitTree(root, ref), ref };
}

/** The runbooks agreed in the hub. */
async function runbookIds(tree: Tree, config: Config): Promise<string[]> {
  const out: string[] = [];
  for (const id of await tree.dirs(config.paths.runbooks))
    if ((await tree.read(runbookPath(config.paths, id))) !== undefined) out.push(id);
  return out;
}

/** Branches `cupola/<name>` on origin, or locally with `local`. */
async function cupolaBranches(root: string, local = false): Promise<string[]> {
  const names: string[] = [];
  try {
    const out = await git(root, ["ls-remote", "--heads", "origin", "refs/heads/cupola/*"]);
    for (const line of out.split("\n")) {
      const m = /refs\/heads\/cupola\/(\S+)$/.exec(line);
      if (m?.[1]) names.push(m[1]);
    }
  } catch {
    // no origin, or unreachable
  }
  if (local) {
    const out = await git(root, [
      "for-each-ref",
      "--format=%(refname:strip=3)",
      "refs/heads/cupola/",
    ]).catch(() => "");
    names.push(...out.split("\n").filter(Boolean));
  }
  return names;
}

function refOf(name: string, runbooks: string[]): ExecutionRef | undefined {
  const m = NUMBERED.exec(name);
  if (!m?.[1] || !runbooks.includes(m[1])) return undefined;
  return { id: name, runbook: m[1], n: Number(m[2]) };
}

/** Every execution of the given runbooks: merged ones on origin's default branch, open ones by their branch. */
export async function executionRefs(
  root: string,
  config: Config,
  tree: Tree,
  runbooks: string[],
): Promise<ExecutionRef[]> {
  const seen = new Map<string, ExecutionRef>();
  for (const rb of runbooks) {
    for (const f of await tree.list(executionsDir(config.paths, rb))) {
      const m = /^(\d+)\.md$/.exec(f);
      if (m) seen.set(`${rb}-${m[1]}`, { id: `${rb}-${m[1]}`, runbook: rb, n: Number(m[1]) });
    }
  }
  for (const name of await cupolaBranches(root)) {
    const ref = refOf(name, runbooks);
    if (ref && !seen.has(ref.id)) seen.set(ref.id, ref);
  }
  return [...seen.values()].sort((a, b) =>
    a.runbook === b.runbook ? a.n - b.n : a.runbook < b.runbook ? -1 : 1,
  );
}

interface Loaded {
  ref: ExecutionRef;
  front: ExecutionFront;
  status: StatusResult;
}

/** The hub's root for reading: this checkout when it is the hub's, else the hub's main checkout. */
async function hubRoot(io: Io): Promise<{ root: string; main: string; config: Config }> {
  const ws = await workspace(io);
  return { root: ws.here.isHub ? ws.root : ws.hub.main, main: ws.hub.main, config: ws.config };
}

/**
 * Reads an execution and derives its status: its document on its branch
 * (origin's, or the local one when newer), else on origin's default branch once merged.
 */
async function load(
  io: Io,
  root: string,
  config: Config,
  ref: ExecutionRef,
  agreedTree: Tree,
): Promise<Loaded> {
  const branch = workBranchName(ref.id);
  const path = executionPath(config.paths, ref.runbook, ref.n);
  const own = await workTree(root, branch);
  const raw =
    (own.ref === "HEAD" ? undefined : await own.tree.read(path)) ?? (await agreedTree.read(path));
  if (raw === undefined) throw new MissingWorkError(`no execution ${ref.id}: no ${path}`);
  const doc = parseExecution(raw);
  const parsed = ExecutionFront.safeParse(doc.front);
  if (!parsed.success)
    throw new Error(`${path}: its front matter is not an execution's (cupola check says why)`);
  const front = parsed.data;
  const book = await agreedTree.read(runbookPath(config.paths, ref.runbook));
  const runbookSteps = book === undefined ? [] : parseRunbook(book).steps.map((s) => s.id);
  const { steps } = arrangedSteps(runbookSteps, doc.arrangement);
  const state = executionState(steps, doc.records);
  const host = (io.host ?? codeHost)(root);
  const change = await host.findChange(branch);
  const gate =
    front.result && change?.state === "open" && !change.draft
      ? await gateReactions(root, host, change, own.tree, ref.id, config)
      : undefined;
  const waits = await waitsFor(io, root, config, agreedTree, front);
  const reach =
    front.result && change?.state === "open" && !change.draft
      ? await host.reach(change, ref.id)
      : undefined;
  const status = deriveExecution({
    id: ref.id,
    front,
    state,
    change,
    ...(gate ? { gate } : {}),
    ...(change?.state === "merged" && (await untidy(root, branch)) ? { untidy: true } : {}),
    ...(waits.length > 0 ? { waits } : {}),
    ...(reach ? { reach } : {}),
  });
  return { ref, front, status };
}

/**
 * An execution for an epic waits for the executions of the runbooks before
 * its own in the epic's procedures: each must have one whose change is merged.
 */
async function waitsFor(
  io: Io,
  root: string,
  config: Config,
  tree: Tree,
  front: ExecutionFront,
): Promise<string[]> {
  const raw = await tree.read(epicPath(config.paths, front.for));
  if (raw === undefined) return [];
  const epic = EpicFront.safeParse(parseEpic(raw).front);
  if (!epic.success) return [];
  const order = epic.data.procedures.map((p) => p.runbook);
  const at = order.indexOf(front.runbook);
  if (at <= 0) return [];
  const waits: string[] = [];
  const host = (io.host ?? codeHost)(root);
  for (const rb of order.slice(0, at)) {
    const refs = await executionRefs(root, config, tree, [rb]);
    let merged = false;
    let open: string | undefined;
    for (const r of refs) {
      const path = executionPath(config.paths, r.runbook, r.n);
      const own = await workTree(root, workBranchName(r.id));
      const text =
        (own.ref === "HEAD" ? undefined : await own.tree.read(path)) ?? (await tree.read(path));
      const of =
        text === undefined ? undefined : ExecutionFront.safeParse(parseExecution(text).front);
      if (of?.data?.for !== front.for) continue;
      const change = await host.findChange(workBranchName(r.id));
      if (change?.state === "merged") merged = true;
      else if (change?.state !== "closed") open = r.id;
    }
    if (!merged) waits.push(open ?? rb);
  }
  return waits;
}

/**
 * The status of an execution, or undefined when `id` is not one: an
 * execution's id is `<runbook>-<n>`, of a runbook agreed in the hub.
 */
export async function executionStatus(
  io: Io,
  root: string,
  config: Config,
  id: string,
): Promise<StatusResult | undefined> {
  const m = NUMBERED.exec(id);
  if (!m?.[1] || !isWorkId(id)) return undefined;
  const { tree } = await agreed(root);
  const rb = m[1];
  if ((await tree.read(runbookPath(config.paths, rb))) === undefined) return undefined;
  return (await load(io, root, config, { id, runbook: rb, n: Number(m[2]) }, tree)).status;
}

/** The executions carried out for an epic or a case, of the given runbooks (all, when not given). */
export async function executionsFor(
  io: Io,
  root: string,
  config: Config,
  target: string,
  runbooks?: string[],
): Promise<{ id: string; runbook: string; status: StatusResult }[]> {
  const { tree } = await agreed(root);
  const books = runbooks ?? (await runbookIds(tree, config));
  const out: { id: string; runbook: string; status: StatusResult }[] = [];
  for (const ref of await executionRefs(root, config, tree, books)) {
    let loaded: Loaded;
    try {
      loaded = await load(io, root, config, ref, tree);
    } catch (error) {
      if (error instanceof MissingWorkError) continue;
      throw error;
    }
    if (loaded.front.for === target)
      out.push({ id: ref.id, runbook: ref.runbook, status: loaded.status });
  }
  return out;
}

export interface ExecutionOptions {
  json: boolean;
  for?: string | undefined;
  params?: string[];
  step?: string | undefined;
  result?: string | undefined;
  bodyFile?: string | undefined;
}

function parseParams(given: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const p of given) {
    const at = p.indexOf("=");
    if (at <= 0) throw new Error(`--param takes <name>=<value>, not ${JSON.stringify(p)}`);
    const name = p.slice(0, at).trim();
    if (name in out) throw new Error(`--param ${name} is given twice`);
    out[name] = p.slice(at + 1).trim();
  }
  return out;
}

/**
 * `cupola execution start <runbook> --for <epic|case> [--param <name>=<value>…]`:
 * starts an execution of an agreed runbook — its record from the template, on
 * its own branch, with a draft change open — and prints it. For an epic, the
 * runbook must be one of its procedures and the epic released (or, with no
 * specs, agreed); its params come from the epic. Run again for an epic, it
 * gives the execution there is.
 */
export async function executionStart(
  io: Io,
  runbook: string,
  opts: ExecutionOptions,
): Promise<number> {
  const target = opts.for;
  if (!target || !isWorkId(target)) throw new Error("give what it is for: --for <epic|case>");
  if (!isWorkId(runbook)) throw new Error(`${JSON.stringify(runbook)} is not a runbook id`);
  const { root, main, config } = await hubRoot(io);
  const { tree, ref: agreedRef } = await agreed(root);
  const bookFile = runbookPath(config.paths, runbook);
  const raw = await tree.read(bookFile);
  if (raw === undefined)
    throw new Error(`no ${bookFile} on origin's default branch: no agreed runbook ${runbook}`);
  const book = RunbookFront.safeParse(parseRunbook(raw).front);
  if (!book.success)
    throw new Error(`${bookFile}: its front matter is not a runbook's (cupola check says why)`);

  let params = parseParams(opts.params ?? []);
  const epicRaw = await tree.read(epicPath(config.paths, target));
  if (epicRaw !== undefined) {
    const epic = EpicFront.safeParse(parseEpic(epicRaw).front);
    if (!epic.success)
      throw new Error(`${epicPath(config.paths, target)}: not an epic's front matter`);
    const procedure = epic.data.procedures.find((p) => p.runbook === runbook);
    if (!procedure) throw new Error(`${runbook} is not one of ${target}'s procedures`);
    if (Object.keys(params).length > 0)
      throw new Error(
        `an epic's execution takes its params from the epic (${target}'s procedures)`,
      );
    params = Object.fromEntries(
      Object.entries(procedure.params ?? {}).map(([k, v]) => [k, String(v)]),
    );
    // Run again (cupola-complete interrupted): the execution there is.
    const there = (await executionsFor(io, root, config, target, [runbook])).find(
      (e) => e.status.status !== "dropped",
    );
    if (there) {
      io.out(
        opts.json
          ? JSON.stringify({
              id: there.id,
              existing: true,
              status: there.status.status,
              change: there.status.change,
            })
          : `${there.id} exists (${there.status.status})`,
      );
      return 0;
    }
    const now = await workStatus(io, root, config, target);
    if (now.status !== "done" && now.status !== "operating")
      throw new Error(
        `${target} is ${now.status}: an epic's executions start once it is released (with no specs, agreed)`,
      );
  } else {
    const found = await (await trackerOf(io)).show(target);
    if (!found) throw new Error(`no epic ${target} agreed, and no case ${target} in the tracker`);
    if (!found.open) throw new Error(`case ${target} is closed`);
  }
  const declared = Object.keys(book.data.params);
  const missing = declared.filter((k) => !(k in params) || params[k] === "");
  if (missing.length > 0)
    throw new Error(
      `${runbook} needs ${missing.map((k) => `--param ${k}=<${book.data.params[k]}>`).join(" ")}`,
    );
  const unknown = Object.keys(params).filter((k) => !declared.includes(k));
  if (unknown.length > 0) throw new Error(`${runbook} has no param ${unknown.join(", ")}`);

  // n counts this runbook's executions, never reused: merged, on origin, or only here.
  const taken = [
    ...(await executionRefs(root, config, tree, [runbook])).map((r) => r.n),
    ...(await cupolaBranches(main, true)).flatMap((b) => refOf(b, [runbook])?.n ?? []),
  ];
  const n = Math.max(0, ...taken) + 1;
  const id = `${runbook}-${n}`;
  const branch = workBranchName(id);
  const version = await git(root, ["log", "-1", "--format=%H", agreedRef, "--", bookFile]);
  const path =
    (await existingWorktree(main, branch)) ??
    join(dirname(main), `${basename(main)}.worktrees`, id);
  if (!(await existingWorktree(main, branch))) await addWorktree(main, path, branch, {});
  const doc = executionPath(config.paths, runbook, n);
  const list = Object.entries(params);
  const text = readFileSync(templatePath("execution"), "utf8")
    .replaceAll("{{execution-id}}", id)
    .replaceAll("{{runbook-id}}", runbook)
    .replaceAll("{{runbook-title}}", book.data.title)
    .replaceAll("{{commit}}", version)
    .replaceAll("{{epic-or-case}}", target)
    .replaceAll("{{params}}", JSON.stringify(params))
    .replaceAll(
      "{{params-list}}",
      list.length > 0 ? list.map(([k, v]) => `${k} = ${v}`).join(", ") : "none",
    )
    .replaceAll("{{YYYY-MM-DD}}", await today(io));
  await mkdir(join(path, executionsDir(config.paths, runbook)), { recursive: true });
  await writeFile(join(path, doc), text);
  await commitPaths(path, branch, [doc], `cupola: ${id}: start`);
  const change = await ensureChange(io, main, branch, {
    title: `${book.data.title} (${id})`,
    body: changeBody(id, runbook, target),
    draft: true,
  });
  io.out(
    opts.json
      ? JSON.stringify({ id, runbook, for: target, params, path, document: doc, change })
      : `${id}: ${change.url} (${path})`,
  );
  return 0;
}

function changeBody(id: string, runbook: string, target: string): string {
  return [
    `<!-- cupola:change ${JSON.stringify({ kind: "execution", work: id, method: 1 })} -->`,
    `Execution \`${id}\` of the runbook \`${runbook}\`, for ${target}. Each step it records is a commit; merging this change accepts the record (execution acceptance), which stays as it is.`,
    "",
  ].join("\n");
}

async function ensureChange(
  io: Io,
  main: string,
  branch: string,
  opts: { title: string; body: string; draft: boolean },
) {
  const host = (io.host ?? codeHost)(main);
  const found = await host.findChange(branch);
  if (found?.state === "open") return found;
  const base = await originDefaultBranch(main);
  if (!base) throw new Error("cannot tell origin's default branch");
  return host.openChange({ branch, base, ...opts });
}

const STEP_RESULTS = ["done", "stopped"];
const END_RESULTS = ["finished", "given-up"];

/**
 * `cupola execution record <execution> --step <P#|X#> --result done|stopped --body-file <f>`,
 * or `--result finished|given-up --body-file <f>`: records one step of an
 * execution in the human's words, or its end, as one commit on its branch,
 * pushed. The end marks its change ready for acceptance and tells the cases.
 */
export async function executionRecord(io: Io, id: string, opts: ExecutionOptions): Promise<number> {
  const result = opts.result ?? "";
  const step = opts.step;
  if (step !== undefined ? !STEP_RESULTS.includes(result) : !END_RESULTS.includes(result))
    throw new Error(
      step !== undefined
        ? "a step is recorded --result done or stopped"
        : "give --step <P#> --result done|stopped, or --result finished|given-up",
    );
  if (!opts.bodyFile) throw new Error("give the human's words, one line: --body-file <file>");
  const line = (await readFile(resolve(io.cwd, opts.bodyFile), "utf8")).trim();
  if (line === "" || line.includes("\n")) throw new Error("a record is one line");
  if (line.includes("{{")) throw new Error("the record still has template placeholders ({{…}})");

  const { root, main, config } = await hubRoot(io);
  const now = await executionStatus(io, root, config, id);
  if (!now?.execution) throw new MissingWorkError(`no execution ${id}`);
  const ex = now.execution;
  const ended = ex.result !== null;
  if (now.status === "done" || now.status === "dropped")
    throw new Error(`${id} is ${now.status}: nothing more is recorded`);
  if (now.status === "awaiting-acceptance")
    throw new Error(
      `${id} is awaiting acceptance: its record changes only after a No-Go sends it back to a step`,
    );
  if (now.status === "waiting" && result !== "given-up")
    throw new Error(`${id} is waiting: ${now.next.text}`);
  if (step !== undefined) {
    if (!ex.steps.includes(step))
      throw new Error(`${id} has no step ${step} (${ex.steps.join(", ")})`);
    // Sent back after its end: any step may be done again. Otherwise one at a time, in order.
    if (!ended && step !== ex.next)
      throw new Error(
        ex.next
          ? `${id} goes on at ${ex.next}, not ${step}: steps are recorded in their order`
          : `every step of ${id} is done: record its end (--result finished)`,
      );
  } else if (result === "finished" && ex.result !== "finished" && (ex.next || ex.stopped)) {
    throw new Error(`${id} is not done: ${ex.next ?? ex.stopped} is next`);
  }

  const branch = workBranchName(id);
  let path = await existingWorktree(main, branch);
  if (!path) {
    path = join(dirname(main), `${basename(main)}.worktrees`, id);
    await addWorktree(main, path, branch, {
      mustExist: `an execution's branch is made by \`cupola execution start\``,
    });
  } else {
    // Someone else may have recorded from another checkout: take theirs in first.
    try {
      await git(path, [
        "fetch",
        "--quiet",
        "origin",
        `+refs/heads/${branch}:refs/remotes/origin/${branch}`,
      ]);
      await git(path, ["merge", "--ff-only", "--quiet", `origin/${branch}`]);
    } catch {
      throw new Error(
        `${path} and origin's ${branch} have both moved on, or it has changes in the way; merge origin/${branch} into it, push, and run again`,
      );
    }
  }
  const doc = executionPath(config.paths, ex.runbook, Number(NUMBERED.exec(id)?.[2]));
  const file = join(path, doc);
  let text = await readFile(file, "utf8");
  const day = await today(io);
  const who = await git(path, ["config", "user.name"]).catch(() => "unknown");
  const again = ex.result === result && step === undefined;
  if (step !== undefined) {
    text = insertBefore(text, NEXT_STEP, `- ${step} ${result} (${day}, ${who}): ${line}`);
    if (ended) text = setResult(text, null);
  } else if (!again) {
    text = insertBefore(text, RESULT_MARK, `- ${result} (${day}, ${who}): ${line}`);
    text = setResult(text, result);
  }
  await writeFile(file, text);
  await commitPaths(path, branch, [doc], `cupola: ${id}: ${step ? `${step} ` : ""}${result}`);

  // The change: ready for acceptance at the end, a draft again when a step is done over after it.
  const host = (io.host ?? codeHost)(main);
  const change = await ensureChange(io, main, branch, {
    title: id,
    body: changeBody(id, ex.runbook, ex.for),
    draft: step !== undefined,
  });
  if (step === undefined && change.draft) await host.markReady(change.number);
  if (step !== undefined && ended && !change.draft) await host.markDraft(change.number);

  const logged: string[] = [];
  if (step === undefined) {
    // People following the cases are told; the case's status never comes from this line.
    const tracker = await trackerOf(io);
    const epicText = await (await agreed(root)).tree.read(epicPath(config.paths, ex.for));
    const epic =
      epicText === undefined ? undefined : EpicFront.safeParse(parseEpic(epicText).front);
    const cases = epic?.success ? epic.data.cases : [ex.for];
    const what = `execution ${id} ${result === "given-up" ? "given up" : "finished"}`;
    for (const c of cases) {
      const shown = await tracker.show(c);
      if (!shown || shown.text.includes(`${what}:`)) continue;
      await tracker.log(c, `${day} ${what}: ${line}`);
      logged.push(c);
    }
  }
  const after = await executionStatus(io, root, config, id);
  io.out(
    opts.json
      ? JSON.stringify({
          id,
          ...(step ? { step } : {}),
          result,
          logged,
          status: after?.status,
          next: after?.next,
        })
      : `${id}: ${step ? `${step} ` : ""}${result}; ${after?.status ?? ""}`,
  );
  return 0;
}

function insertBefore(text: string, marker: string, entry: string): string {
  const at = text.indexOf(marker);
  if (at < 0) return `${text.trimEnd()}\n${entry}\n`;
  // Entries follow each other, one per line, right above the marker.
  const before = text.slice(0, at).replace(/\n*$/, "\n");
  const sep = /\n- [^\n]*\n$/.test(before) ? "" : "\n";
  return `${before}${sep}${entry}\n\n${text.slice(at)}`;
}

function setResult(text: string, value: string | null): string {
  const fm = /^---\n([\s\S]*?)\n---/.exec(text);
  if (!fm) return text;
  const lines = (fm[1] ?? "").split("\n").filter((l) => !/^result:/.test(l));
  lines.push(value ? `result: ${value}` : "result:");
  return `---\n${lines.join("\n")}\n---${text.slice(fm[0].length)}`;
}

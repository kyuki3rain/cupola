import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { mountWork } from "../code.js";
import { epicPath, resolveComponents } from "../config.js";
import { ENGINE_LANGUAGE, specPath } from "../engine/cc-sdd.js";
import { commitPaths, workBranch } from "../git.js";
import type { Io } from "../io.js";
import { repoRoot } from "../repo.js";
import { writeInside } from "../safe-write.js";
import { epicFront, initSpecJson, newBlock, readBlock, specNamesOf } from "../spec.js";
import { assertWorkId, workBranchName } from "../work.js";
import { workspace } from "../workspace.js";
import { snapshotEpic } from "./revision.js";

const INIT_TEMPLATE = ".kiro/settings/templates/specs/init.json";

/**
 * `cupola spec init <spec> --epic <epic>`: creates a full spec's `spec.json`
 * on the spec's branch, from the engine's template and with Cupola's block,
 * and pushes it. Run in the spec's worktree, after the epic's start. Running
 * it again on a spec that exists changes nothing.
 */
export async function specInit(
  io: Io,
  spec: string,
  opts: { epic?: string | undefined; json: boolean },
): Promise<number> {
  if (!opts.epic) throw new Error("name the spec's epic: --epic <epic>");
  assertWorkId(spec);
  assertWorkId(opts.epic);
  const root = await repoRoot(io.cwd);
  const branch = await workBranch(root);
  if (branch !== workBranchName(spec)) {
    throw new Error(
      `${spec} is created on ${workBranchName(spec)}, but this checkout is on ${branch}`,
    );
  }
  const ws = await workspace(io);
  const config = ws.config;
  // In a component's repository the agreed epic is copied from the hub.
  await snapshotEpic(ws, root, opts.epic);
  const epicFile = epicPath(config.paths, opts.epic);
  if (!existsSync(join(root, epicFile))) {
    throw new Error(`${epicFile} is not on this branch: is the epic agreed (its change merged)?`);
  }
  const { front, epic } = epicFront(epicFile, await readFile(join(root, epicFile), "utf8"));
  const named = specNamesOf(opts.epic, front.specs);
  const component = named.find((s) => s.name === spec)?.component;
  if (!component) {
    const names = named.map((s) => s.name).join(", ");
    throw new Error(`${spec} is not a spec of ${opts.epic}; its specs are ${names}`);
  }
  if (!resolveComponents(config).some((c) => c.name === component)) {
    throw new Error(`component ${component} is not configured in .cupola/config.json`);
  }
  if (ws.repoOf(component) !== ws.here.slug) {
    throw new Error(
      `${spec} is a spec of ${component}, which lives in ${ws.repoOf(component)}, not ${ws.here.slug}: create its worktree with \`cupola worktree ${spec}\``,
    );
  }

  const dir = specPath(spec);
  const file = join(dir, "spec.json");
  const block = newBlock(opts.epic, epic, component);
  let created = false;
  if (existsSync(join(root, file))) {
    const existing = readBlock(file, await readFile(join(root, file), "utf8"));
    if (!existing) throw new Error(`${file} exists without Cupola's block: it is not this spec`);
    if (existing.epic !== block.epic || existing.component !== block.component) {
      throw new Error(`${file} belongs to ${existing.epic} (${existing.component})`);
    }
  } else {
    const template = join(root, INIT_TEMPLATE);
    if (!existsSync(template)) {
      throw new Error(
        `${INIT_TEMPLATE} is missing; install the spec engine with \`cupola update\``,
      );
    }
    const now = (io.now?.() ?? new Date()).toISOString();
    await writeInside(
      root,
      file,
      initSpecJson(await readFile(template, "utf8"), spec, ENGINE_LANGUAGE, now, block),
    );
    created = true;
  }
  // Pushes too when an earlier run committed but could not push.
  await commitPaths(root, branch, [dir], `spec: init ${spec}`);
  // With every document in the hub, the component's code is mounted next to it.
  await mountWork(ws, root, spec, branch);
  const result = { spec, epic: opts.epic, component, path: file, created };
  io.out(opts.json ? JSON.stringify(result) : `${spec}: ${created ? "created" : "exists"} ${file}`);
  return 0;
}

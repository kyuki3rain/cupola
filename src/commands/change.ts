import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { git, originDefaultBranch, pushBranch } from "../git.js";
import { codeHostAt } from "../host/index.js";
import type { Io } from "../io.js";
import { repoRoot } from "../repo.js";
import { branchOf, existingWorktree } from "./worktree.js";

/**
 * `cupola change open <name> --title <title> --body-file <file>`: for work done outside the flow
 * (setting a project up, an ADR, a steering change), which a person reviews and merges with no
 * gate: pushes the branch `cupola/<name>` and opens a change for it against origin's default
 * branch, ready to merge. Run in the repository the work is in. On a host with no changes of its
 * own (plain git), the branch is pushed and named. Opening it again names the change it has.
 */
export async function changeOpen(
  io: Io,
  name: string | undefined,
  opts: { json: boolean; title?: string | undefined; bodyFile?: string | undefined },
): Promise<number> {
  const branch = branchOf(name ?? "");
  if (!opts.title) throw new Error("change open takes --title <title>");
  if (!opts.bodyFile) throw new Error("change open takes --body-file <file>");
  const body = readFileSync(resolve(io.cwd, opts.bodyFile), "utf8");
  const root = await repoRoot(io.cwd);
  const here = await git(root, ["symbolic-ref", "--quiet", "--short", "HEAD"]).catch(() => "");
  if (here !== branch) {
    const tree = await existingWorktree(root, branch);
    throw new Error(
      `${root} is on ${here || "no branch"}, not ${branch}; run this in ${tree ?? `the worktree of ${name} (cupola worktree ${name})`}`,
    );
  }
  if ((await git(root, ["status", "--porcelain"])) !== "")
    throw new Error(`${root} has uncommitted changes; commit them before the change is opened`);
  const base = await originDefaultBranch(root);
  if (!base) throw new Error("cannot tell origin's default branch");
  await pushBranch(root, branch);
  const host = await (io.host ? Promise.resolve(io.host(root)) : codeHostAt(root));
  if (!host) {
    io.out(
      opts.json
        ? JSON.stringify({ branch, base, change: null })
        : `pushed ${branch}; this host has no changes of its own: merge it into ${base}`,
    );
    return 0;
  }
  const found = await host.findChange(branch);
  const change =
    found && found.state === "open"
      ? found
      : await host.openChange({ branch, base, title: opts.title, body, draft: false });
  io.out(opts.json ? JSON.stringify({ branch, base, change }) : change.url);
  return 0;
}

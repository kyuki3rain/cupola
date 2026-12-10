import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { listAdrs, renderAdrList } from "../adr.js";
import { DEFAULT_PATHS, pathsAt } from "../config.js";
import { parseFrontMatter } from "../frontmatter.js";
import { git } from "../git.js";
import type { Io } from "../io.js";
import { repoRoot } from "../repo.js";
import { workspace } from "../workspace.js";
import { type PendingAdr, pendingAdrs } from "./adr.js";
import { openCtx } from "./ctx.js";
import { loadState } from "./state.js";

/**
 * The messages the ADRs of the repository already record: those in the working tree, and those
 * on any branch (an ADR waiting in its own change is not pending again). A branch that cannot be
 * read is skipped: the worst case is an ADR offered twice, which its author sees.
 */
async function recordedMessages(root: string, adrDir: string): Promise<Set<string>> {
  const froms: string[] = [];
  const dir = join(root, adrDir);
  if (existsSync(dir))
    for (const f of await readdir(dir)) {
      if (!f.endsWith(".md")) continue;
      const from = parseFrontMatter(await readFile(join(dir, f), "utf8")).data.from;
      if (typeof from === "string") froms.push(from);
    }
  try {
    const refs = (
      await git(root, ["for-each-ref", "--format=%(refname)", "refs/heads", "refs/remotes"])
    )
      .split("\n")
      .filter(Boolean);
    if (refs.length > 0) {
      const found = await git(root, ["grep", "-h", "-E", "^from: ", ...refs, "--", adrDir]).catch(
        () => "",
      );
      froms.push(
        ...found.split("\n").map((l) =>
          l
            .replace(/^from:\s*/, "")
            .replace(/^["']|["']$/g, "")
            .trim(),
        ),
      );
    }
  } catch {
    // No refs to look at.
  }
  return new Set(froms.filter((f) => f.startsWith("message ")).map((f) => f.slice(8)));
}

function describe(p: PendingAdr): string {
  return `${p.message} (${p.about}): ${p.by} chose ${p.chosen} over the recommended ${p.recommended}: ${p.why}`;
}

/** `cupola adr pending`: the answers that departed from the recommendation and have no ADR yet. */
export async function adrCommand(
  io: Io,
  sub: string | undefined,
  opts: { json: boolean; session?: string | undefined; appliesTo?: string[] | undefined },
): Promise<number> {
  if (sub === "list") return adrList(io, opts);
  if (sub !== "pending") throw new Error("adr takes pending | list");
  const ctx = await openCtx(io, opts.session);
  // Read-only: merges are not ingested here, `status` does that.
  const st = await loadState(ctx, { ingest: false });
  const adrDir = (await pathsAt(ctx.root)).adr;
  const pending = pendingAdrs(st.plain, st.derived, await recordedMessages(ctx.root, adrDir));
  if (opts.json) io.out(JSON.stringify({ adr: adrDir, pending }));
  else if (pending.length === 0) io.out("No choice is waiting for an ADR.");
  else for (const p of pending) io.out(describe(p));
  return 0;
}

/** `cupola adr list`: the decision records of the hub, newest first, optionally those applying to given things. */
async function adrList(
  io: Io,
  opts: { json: boolean; appliesTo?: string[] | undefined },
): Promise<number> {
  const root = await repoRoot(io.cwd);
  let dir: string = DEFAULT_PATHS.adr;
  let at = root;
  try {
    const ws = await workspace(io);
    dir = ws.config.paths.adr;
    at = existsSync(join(root, dir)) ? root : ws.hub.main;
  } catch {
    // Without a configuration the default place is read here.
  }
  const { adrs, problems } = await listAdrs(
    at,
    dir,
    (opts.appliesTo ?? [])
      .flatMap((v) => v.split(","))
      .map((v) => v.trim())
      .filter(Boolean),
  );
  if (opts.json) io.out(JSON.stringify({ adrs, problems }));
  else {
    io.out(renderAdrList(adrs));
    for (const p of problems) io.out(`${p.file}: ${p.message}`);
  }
  return problems.length > 0 ? 1 : 0;
}

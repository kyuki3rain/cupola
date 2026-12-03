import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { appendFile, mkdir, readdir, readFile, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { cloneUrlOf } from "../config.js";
import { git } from "../git.js";
import { repoOf } from "../host/github.js";
import type { Io } from "../io.js";
import { checkoutDirs, cloneDir, sameUrl, workspaceOfHub } from "../workspace.js";

const run = promisify(execFile);

/** The clone URL of a repository, from the hub's: the same host and form, another `owner/name`. */
export function cloneUrl(hubUrl: string, slug: string): string {
  const m = /^(.*[:/])[^/:]+\/[^/]+?(\.git)?(\/?)$/.exec(hubUrl.trim());
  if (!m) throw new Error(`cannot derive a clone URL for ${slug} from the hub's origin ${hubUrl}`);
  return `${m[1]}${slug}${m[2] ?? ""}`;
}

interface Cloned {
  repo: string;
  dir: string;
  cloned: boolean;
  problem?: string;
}

/**
 * `cupola workspace setup`: clones every other repository of the
 * configuration under the hub, records in each checkout which repository it
 * is and where its hub is, and keeps the clones out of the hub's status.
 * Running it again verifies what is there and clones what is missing.
 */
export async function workspaceSetup(io: Io, opts: { json: boolean }): Promise<number> {
  const ws = await workspaceOfHub(io);
  const hubUrl = await git(ws.hub.main, ["remote", "get-url", "origin"]);
  await git(ws.hub.main, ["config", "cupola.repo", ws.hub.slug]);
  const results: Cloned[] = [];
  const exclude: string[] = [];
  const known = await checkoutDirs(ws.hub.main);
  for (const slug of ws.repos.filter((s) => s !== ws.hub.slug)) {
    // A workspace that exists may hold the clone under another name: found by its origin.
    // Code mounted in the hub's tree is always at its clone's name, where every worktree mounts it.
    const codeOnly = !ws.slugs.includes(slug);
    const recorded = codeOnly ? undefined : known.get(slug.toLowerCase());
    const found = codeOnly ? undefined : (recorded ?? (await existingClone(ws.hub.main, slug)));
    const dir = found ? join(ws.hub.main, found) : cloneDir(ws.hub.main, slug);
    const name = dir.slice(ws.hub.main.length + 1);
    if (name !== cloneDir(ws.hub.main, slug).slice(ws.hub.main.length + 1)) {
      await git(ws.hub.main, ["config", `cupola.${slug}.checkout`, name]);
    }
    exclude.push(`/${name}/`, `/${name}.worktrees/`);
    let cloned = false;
    if (!existsSync(dir)) {
      try {
        await run("git", [
          "clone",
          "--quiet",
          cloneUrlOf(ws.config, slug) ?? cloneUrl(hubUrl, slug),
          dir,
        ]);
        cloned = true;
      } catch (error) {
        results.push({ repo: slug, dir, cloned, problem: `clone failed: ${firstLine(error)}` });
        continue;
      }
    } else if (!existsSync(join(dir, ".git"))) {
      results.push({ repo: slug, dir, cloned, problem: `${dir} exists and is not a git checkout` });
      continue;
    }
    const originUrl = await git(dir, ["remote", "get-url", "origin"]).catch(() => "");
    const origin = repoOf(originUrl);
    const named = await git(dir, ["config", "--get", "cupola.repo"]).catch(() => "");
    const local = /^(\/|file:|\.)/.test(originUrl);
    const byUrl = sameUrl(cloneUrlOf(ws.config, slug), originUrl);
    if (
      !local &&
      !byUrl &&
      origin !== slug.toLowerCase() &&
      named.toLowerCase() !== slug.toLowerCase()
    ) {
      results.push({
        repo: slug,
        dir,
        cloned,
        problem: `${dir}'s origin is ${origin ?? "missing"}, not ${slug}`,
      });
      continue;
    }
    await git(dir, ["config", "cupola.repo", slug]);
    await git(dir, ["config", "cupola.hub", ws.hub.main]);
    results.push({ repo: slug, dir, cloned });
  }
  await excludeFromHub(ws.hub.main, exclude);
  const ok = results.every((r) => !r.problem);
  if (opts.json) io.out(JSON.stringify({ ok, hub: ws.hub.main, repos: results }));
  else {
    for (const r of results)
      io.out(`${r.repo}: ${r.problem ?? (r.cloned ? `cloned into ${r.dir}` : `at ${r.dir}`)}`);
    if (results.length === 0) io.out("One repository: nothing to set up.");
  }
  return ok ? 0 : 1;
}

/**
 * A main checkout directly under the hub whose origin is the repository (a
 * `.git` directory: a worktree has a `.git` file), when the clone is not at its
 * default place.
 */
async function existingClone(hubMain: string, slug: string): Promise<string | undefined> {
  if (existsSync(cloneDir(hubMain, slug))) return undefined;
  for (const entry of await readdir(hubMain, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dotGit = join(hubMain, entry.name, ".git");
    if (!existsSync(dotGit) || !(await stat(dotGit)).isDirectory()) continue;
    const url = await git(join(hubMain, entry.name), ["remote", "get-url", "origin"]).catch(
      () => "",
    );
    if (repoOf(url) === slug.toLowerCase()) return entry.name;
  }
  return undefined;
}

/** Adds the clones and their worktrees to the hub's `.git/info/exclude`, once each. */
async function excludeFromHub(hubMain: string, lines: string[]): Promise<void> {
  if (lines.length === 0) return;
  const file = await git(hubMain, [
    "rev-parse",
    "--path-format=absolute",
    "--git-path",
    "info/exclude",
  ]);
  await mkdir(dirname(file), { recursive: true });
  const have = existsSync(file) ? (await readFile(file, "utf8")).split("\n") : [];
  const add = lines.filter((l) => !have.includes(l));
  if (add.length === 0) return;
  const sep = have.length > 0 && have[have.length - 1] !== "" ? "\n" : "";
  await appendFile(file, `${sep}${add.join("\n")}\n`);
}

function firstLine(error: unknown): string {
  const e = error as { stderr?: string; message?: string };
  return (e.stderr || e.message || String(error)).trim().split("\n")[0] ?? "";
}

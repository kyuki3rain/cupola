import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Change, CodeHost } from "./host.js";

const exec = promisify(execFile);

interface GhPr {
  number: number;
  url: string;
  title?: string;
  state: "OPEN" | "CLOSED" | "MERGED";
  isDraft: boolean;
  headRepositoryOwner?: { login: string };
  headRefOid?: string;
}

/** Exits that are answers, not failures: (exit code, stderr) → accepted. */
type Accept = (code: number, stderr: string) => boolean;

export async function gh(cwd: string, args: string[], accept?: Accept): Promise<string> {
  try {
    const { stdout } = await exec("gh", args, { cwd, maxBuffer: 64 * 1024 * 1024 });
    return stdout.trim();
  } catch (error) {
    const e = error as { code?: string | number; stderr?: string; stdout?: string };
    if (typeof e.code === "number" && accept?.(e.code, e.stderr ?? ""))
      return (e.stdout ?? "").trim();
    if (e.code === "ENOENT") {
      throw new Error("the GitHub CLI (gh) is not installed; install it and run `gh auth login`");
    }
    const detail = (e.stderr ?? "").trim() || "gh failed without a message";
    const auth = /auth|login|token|credential/i.test(detail) ? " (see `gh auth status`)" : "";
    throw new Error(`GitHub: ${detail}${auth}`);
  }
}

/** Runs gh with a description passed as a file, never through a pipe. */
export async function withBody<T>(body: string, f: (file: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "cupola-body-"));
  try {
    const file = join(dir, "body.md");
    await writeFile(file, body);
    return await f(file);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** The owner in a repository URL of any form: https, ssh, scp-like, host aliases, enterprise hosts. */
export function ownerOf(url: string): string | undefined {
  return /[:/]([^/:]+)\/[^/]+?(?:\.git)?\/?$/.exec(url.trim())?.[1]?.toLowerCase();
}

/** `owner/repo` of a repository URL of any form, lowercased. */
export function repoOf(url: string): string | undefined {
  const m = /[:/]([^/:]+)\/([^/]+?)(?:\.git)?\/?$/.exec(url.trim());
  return m ? `${m[1]}/${m[2]}`.toLowerCase() : undefined;
}

/** The owner of origin's repository, which is where work branches are pushed. */
async function originOwner(cwd: string): Promise<string> {
  const { stdout } = await exec("git", ["remote", "get-url", "origin"], { cwd });
  const owner = ownerOf(stdout);
  if (!owner) throw new Error(`cannot tell the owner of origin from ${stdout.trim()}`);
  return owner;
}

function toChange(pr: GhPr): Change {
  return {
    number: pr.number,
    url: pr.url,
    ...(pr.title !== undefined ? { title: pr.title } : {}),
    state: pr.state.toLowerCase() as Change["state"],
    draft: pr.isDraft,
    ...(pr.headRefOid ? { head: pr.headRefOid } : {}),
  };
}

const FIELDS = "number,url,title,state,isDraft,headRepositoryOwner,headRefOid";

/** GitHub through the `gh` CLI, run in the repository so that it targets its remote. */
export function github(cwd: string): CodeHost {
  return {
    async findChange(branch) {
      const owner = await originOwner(cwd);
      const out = await gh(cwd, [
        "pr",
        "list",
        "--head",
        branch,
        "--state",
        "all",
        "--limit",
        "20",
        "--json",
        FIELDS,
      ]);
      // Another fork may have a branch of the same name; only origin's is this work's.
      const pr = (JSON.parse(out) as GhPr[]).find(
        (p) => p.headRepositoryOwner?.login.toLowerCase() === owner,
      );
      return pr ? toChange(pr) : undefined;
    },
    async openChange({ branch, base, title, body, draft }) {
      const owner = await originOwner(cwd);
      const url = await withBody(body, (file) => {
        const args = [
          "pr",
          "create",
          "--head",
          `${owner}:${branch}`,
          "--base",
          base,
          "--title",
          title,
          "--body-file",
          file,
        ];
        if (draft) args.push("--draft");
        return gh(cwd, args);
      });
      const created = url.split("\n").at(-1) ?? url;
      return toChange(JSON.parse(await gh(cwd, ["pr", "view", created, "--json", FIELDS])) as GhPr);
    },
    async markReady(number) {
      await gh(cwd, ["pr", "ready", String(number)]);
    },
    async markDraft(number) {
      await gh(cwd, ["pr", "ready", String(number), "--undo"]);
    },
  };
}

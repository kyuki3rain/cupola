import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Change, CodeHost, ListedChange, ListedComment } from "./host.js";

const exec = promisify(execFile);

interface GhPr {
  number: number;
  url: string;
  title?: string;
  body?: string;
  state: "OPEN" | "CLOSED" | "MERGED";
  isDraft: boolean;
  headRepositoryOwner?: { login: string };
  headRefOid?: string;
  baseRefName?: string;
  author?: { login?: string } | null;
  mergeable?: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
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
    ...(pr.body !== undefined ? { body: pr.body } : {}),
    state: pr.state.toLowerCase() as Change["state"],
    draft: pr.isDraft,
    ...(pr.baseRefName ? { base: pr.baseRefName } : {}),
    ...(pr.headRefOid ? { head: pr.headRefOid } : {}),
    ...(pr.author?.login ? { author: pr.author.login } : {}),
    // GitHub computes this lazily: UNKNOWN is no answer.
    ...(pr.mergeable === "CONFLICTING" || pr.mergeable === "MERGEABLE"
      ? { conflicting: pr.mergeable === "CONFLICTING" }
      : {}),
  };
}

const FIELDS =
  "number,url,title,body,state,isDraft,headRepositoryOwner,headRefOid,baseRefName,author,mergeable";

/** The web address of a repository from a remote URL of any form (https, ssh, scp-like), or undefined. */
export function webUrlOf(remote: string): string | undefined {
  const m = /^(?:[a-z][a-z0-9+.-]*:\/\/)?(?:[^@/]+@)?([^/:]+)[:/](.+?)(?:\.git)?\/?$/i.exec(
    remote.trim(),
  );
  return m ? `https://${m[1]}/${m[2]}` : undefined;
}

/** Whether a branch name matches a pattern whose `*` stands for anything. */
function matches(pattern: string, name: string): boolean {
  const parts = pattern.split("*").map((x) => x.replace(/[.+?^${}()|[\]\\]/g, "\\$&"));
  return new RegExp(`^${parts.join(".*")}$`).test(name);
}

const LIST_QUERY = `query($owner: String!, $name: String!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequests(first: 100, after: $after, orderBy: {field: CREATED_AT, direction: DESC}) {
      pageInfo { hasNextPage endCursor }
      nodes {
        number url title body state isDraft mergeable headRefName baseRefName headRefOid
        headRepositoryOwner { login }
        author { login }
        comments(first: 100) {
          totalCount
          nodes { databaseId author { login __typename } body createdAt authorAssociation reactions(content: EYES) { totalCount } }
        }
      }
    }
  }
}`;

interface GqlPr extends GhPr {
  headRefName: string;
  comments?: {
    totalCount: number;
    nodes: {
      databaseId: number;
      author: { login: string; __typename: string } | null;
      body: string | null;
      createdAt: string;
      authorAssociation?: string;
      reactions?: { totalCount: number };
    }[];
  };
}

/** How many pages of a hundred changes are read before the list is called incomplete. */
const LIST_PAGES = 3;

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
    async listChanges() {
      const owner = await originOwner(cwd);
      const changes: ListedChange[] = [];
      let after: string | undefined;
      let complete = false;
      for (let page = 0; page < LIST_PAGES; page++) {
        const out = await gh(cwd, [
          "api",
          "graphql",
          "-F",
          "owner={owner}",
          "-F",
          "name={repo}",
          ...(after ? ["-F", `after=${after}`] : []),
          "-f",
          `query=${LIST_QUERY}`,
        ]);
        const prs = (
          JSON.parse(out) as {
            data: {
              repository: {
                pullRequests: {
                  pageInfo: { hasNextPage: boolean; endCursor: string };
                  nodes: GqlPr[];
                };
              };
            };
          }
        ).data.repository.pullRequests;
        for (const pr of prs.nodes) {
          // Another fork may have a branch of the same name; only origin's is this work's.
          if (pr.headRepositoryOwner?.login.toLowerCase() !== owner) continue;
          const all = pr.comments && pr.comments.nodes.length >= pr.comments.totalCount;
          const comments: ListedComment[] | undefined = all
            ? pr.comments?.nodes.map((c) => ({
                id: String(c.databaseId),
                author: c.author?.login ?? "",
                bot: c.author?.__typename === "Bot",
                body: c.body ?? "",
                at: c.createdAt,
                ...(c.authorAssociation ? { association: c.authorAssociation } : {}),
                eyes: c.reactions?.totalCount ?? 0,
              }))
            : undefined;
          changes.push({
            ...toChange(pr),
            branch: pr.headRefName,
            ...(comments ? { comments } : {}),
          });
        }
        if (!prs.pageInfo.hasNextPage) {
          complete = true;
          break;
        }
        after = prs.pageInfo.endCursor;
      }
      return { changes, complete };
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
    async updateChange(number, { title, body }) {
      await withBody(body, (file) =>
        gh(cwd, ["pr", "edit", String(number), "--title", title, "--body-file", file]),
      );
    },
    async retargetChange(number, base) {
      await gh(cwd, ["pr", "edit", String(number), "--base", base]);
    },
    async closeChange(number) {
      await gh(cwd, ["pr", "close", String(number)]);
    },
    async markReady(number) {
      await gh(cwd, ["pr", "ready", String(number)]);
    },
    async markDraft(number) {
      await gh(cwd, ["pr", "ready", String(number), "--undo"]);
    },
    async readFile(branch, path) {
      // The remote's branch is what a reviewer sees; the local one is only a fallback.
      for (const ref of [`origin/${branch}`, branch]) {
        try {
          const { stdout } = await exec("git", ["show", `${ref}:${path}`], {
            cwd,
            maxBuffer: 16 * 1024 * 1024,
          });
          return stdout;
        } catch {
          // try the next
        }
      }
      return undefined;
    },
    async fileUrl(branch, path) {
      try {
        const { stdout } = await exec("git", ["remote", "get-url", "origin"], { cwd });
        const base = webUrlOf(stdout);
        return base ? `${base}/blob/${branch}/${path}` : undefined;
      } catch {
        return undefined;
      }
    },
    async remoteBranches(patterns) {
      if (patterns.length === 0) return [];
      try {
        const { stdout } = await exec(
          "git",
          ["ls-remote", "--heads", "origin", ...patterns.map((p) => `refs/heads/${p}`)],
          { cwd },
        );
        return stdout
          .split("\n")
          .map((l) => /\trefs\/heads\/(.+)$/.exec(l)?.[1])
          .filter((n): n is string => n !== undefined && patterns.some((p) => matches(p, n)));
      } catch {
        return [];
      }
    },
  };
}

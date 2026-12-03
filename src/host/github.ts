import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Answer, Author, Change, Check, CodeHost, Feedback } from "./host.js";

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

/** Hidden in every answer Cupola writes, so that it can tell its answers from anyone else's. */
const ANSWER = "<!-- cupola:answer -->";
/** Hidden in the comment that settles a review's remark, which GitHub cannot resolve itself. */
const settledMark = (id: string) => `<!-- cupola:settled ${id} -->`;
/** Hidden in the comment that answers a review's remark. */
const onMark = (id: string) => `<!-- cupola:on ${id} -->`;

interface GqlAuthor {
  login: string;
  __typename?: string;
}

interface GqlRemark {
  author: GqlAuthor | null;
  authorAssociation: string;
  body: string;
}

const FEEDBACK_QUERY = `query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      reviews(first: 100) {
        nodes { id state author { login __typename } authorAssociation body submittedAt }
        pageInfo { hasNextPage }
      }
      reviewThreads(first: 100) {
        nodes {
          id isResolved path line originalLine
          comments(first: 100) {
            nodes { author { login __typename } authorAssociation body createdAt }
            pageInfo { hasNextPage }
          }
        }
        pageInfo { hasNextPage }
      }
      comments(first: 100) {
        nodes { author { login __typename } authorAssociation body }
        pageInfo { hasNextPage }
      }
    }
  }
}`;

function who(r: GqlRemark) {
  return {
    author: r.author?.login ?? "",
    association: r.authorAssociation || "NONE",
    bot: r.author?.__typename === "Bot",
  };
}

type Page = { pageInfo?: { hasNextPage: boolean } };

/**
 * The review states whose remark asks for something. An approval's remark
 * ("LGTM") sends nothing back; a dismissed or pending review says nothing yet.
 */
const ASKING = new Set(["COMMENTED", "CHANGES_REQUESTED"]);

/**
 * GitHub's review threads and review bodies as feedback (see `Feedback`). A
 * mark settles or answers only when someone `trusted` wrote it.
 */
export function feedbackOf(
  pr: {
    reviews: {
      nodes: (GqlRemark & { id: string; state: string; submittedAt: string | null })[];
    } & Page;
    reviewThreads: {
      nodes: {
        id: string;
        isResolved: boolean;
        path: string;
        line: number | null;
        originalLine?: number | null;
        comments: { nodes: (GqlRemark & { createdAt: string })[] } & Page;
      }[];
    } & Page;
    comments: { nodes: GqlRemark[] } & Page;
  },
  trusted: (a: Author) => boolean = () => true,
): { feedback: Feedback[]; answers: Answer[] } {
  const pages = [
    pr.reviews,
    pr.reviewThreads,
    pr.comments,
    ...pr.reviewThreads.nodes.map((t) => t.comments),
  ];
  if (pages.some((p) => p.pageInfo?.hasNextPage)) {
    throw new Error(
      "the change has more than 100 reviews, threads, or comments; Cupola cannot read them all yet",
    );
  }
  const said = pr.comments.nodes.filter((c) => trusted(who(c))).map((c) => c.body);
  const has = (mark: string) => said.some((b) => b.includes(mark));
  const threads: Feedback[] = pr.reviewThreads.nodes.flatMap((t) => {
    const [first, ...rest] = t.comments.nodes;
    if (!first) return [];
    // The latest remark that counts: an outsider's reply neither answers nor reopens it.
    const last = [first, ...rest].filter((c) => trusted(who(c))).at(-1);
    return [
      {
        id: `thread:${t.id}`,
        ...who(first),
        body: first.body,
        at: first.createdAt,
        place: { path: t.path, line: t.line ?? t.originalLine ?? null },
        replies: rest.map((c) => ({ ...who(c), body: c.body, at: c.createdAt })),
        open: !t.isResolved,
        answered: last?.body.includes(ANSWER) ?? false,
      },
    ];
  });
  // A review's own remark is on the whole change; GitHub keeps no thread for it.
  // An approval still answers a request (below), but its remark is not feedback.
  const bodies: Feedback[] = pr.reviews.nodes
    .filter((r) => ASKING.has(r.state) && r.body.trim() !== "" && r.submittedAt)
    .map((r) => {
      const id = `review:${r.id}`;
      return {
        id,
        ...who(r),
        body: r.body,
        at: r.submittedAt ?? "",
        place: null,
        replies: [],
        open: !has(settledMark(id)),
        answered: has(onMark(id)),
      };
    });
  const answers = pr.reviews.nodes
    .filter((r) => r.submittedAt)
    .map((r) => ({ ...who(r), at: r.submittedAt ?? "" }));
  return { feedback: [...threads, ...bodies].sort((a, b) => a.at.localeCompare(b.at)), answers };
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
    async body(number) {
      return JSON.parse(await gh(cwd, ["pr", "view", String(number), "--json", "body"]))
        .body as string;
    },
    async reach(change) {
      return { read: change.url, merge: "merge it", feedback: true };
    },
    async setBody(number, body) {
      await withBody(body, (file) => gh(cwd, ["pr", "edit", String(number), "--body-file", file]));
    },
    async markReady(number) {
      await gh(cwd, ["pr", "ready", String(number)]);
    },
    async markDraft(number) {
      await gh(cwd, ["pr", "ready", String(number), "--undo"]);
    },
    async closeChange(number, comment) {
      // One call, so that a retry after a failure does not post the comment twice.
      await gh(cwd, ["pr", "close", String(number), "--comment", comment]);
    },
    async requestReview(number, reviewer) {
      const who = reviewer === "copilot" ? "@copilot" : reviewer;
      await gh(cwd, ["pr", "edit", String(number), "--add-reviewer", who]);
    },
    async feedback(number, trusted) {
      const out = JSON.parse(
        await gh(cwd, [
          "api",
          "graphql",
          "-f",
          `query=${FEEDBACK_QUERY}`,
          "-F",
          "owner={owner}",
          "-F",
          "repo={repo}",
          "-F",
          `number=${number}`,
        ]),
      ) as { data: { repository: { pullRequest: Parameters<typeof feedbackOf>[0] } } };
      return feedbackOf(out.data.repository.pullRequest, trusted);
    },
    async answer(number, id, body, settle) {
      const [kind, node] = [id.slice(0, id.indexOf(":")), id.slice(id.indexOf(":") + 1)];
      if (kind === "thread") {
        await gh(cwd, [
          "api",
          "graphql",
          "-f",
          "query=mutation($id: ID!, $body: String!) { addPullRequestReviewThreadReply(input: {pullRequestReviewThreadId: $id, body: $body}) { comment { id } } }",
          "-f",
          `id=${node}`,
          "-f",
          `body=${body}\n\n${ANSWER}`,
        ]);
        if (settle) {
          await gh(cwd, [
            "api",
            "graphql",
            "-f",
            "query=mutation($id: ID!) { resolveReviewThread(input: {threadId: $id}) { thread { id } } }",
            "-f",
            `id=${node}`,
          ]);
        }
        return;
      }
      if (kind !== "review") throw new Error(`no feedback ${id} on GitHub`);
      const marks = `${ANSWER} ${onMark(id)}${settle ? ` ${settledMark(id)}` : ""}`;
      await withBody(`${body}\n\n${marks}`, (file) =>
        gh(cwd, ["pr", "comment", String(number), "--body-file", file]),
      );
    },
    async hasCi() {
      // GitHub also lists workflows it runs itself (e.g. the Copilot reviewer, under
      // `dynamic/`); only files in .github/workflows/ are the repository's CI.
      const out = await gh(cwd, [
        "api",
        "--paginate",
        "repos/{owner}/{repo}/actions/workflows",
        "--jq",
        '.workflows[] | select(.state == "active") | .path',
      ]);
      return out.split("\n").some((path) => path.startsWith(".github/workflows/"));
    },
    async checks(number) {
      // gh exits 8 while checks are pending, and 1 when one failed or when there are none;
      // any other exit 1 (authentication, network) is a failure, not "no checks".
      const out = await gh(
        cwd,
        ["pr", "checks", String(number), "--json", "name,bucket"],
        (code, stderr) =>
          code === 8 ||
          (code === 1 && (/no checks reported/i.test(stderr) || stderr.trim() === "")),
      );
      if (out === "") return [];
      return (JSON.parse(out) as { name: string; bucket: Check["state"] }[]).map((c) => ({
        name: c.name,
        state: c.bucket,
      }));
    },
  };
}

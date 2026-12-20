import { branchOf, type EpicRef } from "../core/epic.ts";
import { closes, type Review, type ReviewKind } from "../core/review.ts";
import { run } from "../exec.ts";
import { git } from "../git.ts";
import type { Host } from "./host.ts";

const MARK = (key: string) => `<!-- cupola:${key} -->`;
const MARKS = /\n*<!-- cupola:[^>]*-->/g;

/** owner/name of a remote URL of any form (https, ssh, scp-like). */
export function slugOf(url: string): string | undefined {
  const m = /[:/]([^/:]+)\/([^/]+?)(?:\.git)?\/?$/.exec(url.trim());
  return m?.[1] && m[2] ? `${m[1]}/${m[2]}` : undefined;
}

/** The few fields Cupola reads from GitHub's answers. */
interface Pull {
  number: number;
  html_url: string;
  body: string | null;
  state: "open" | "closed";
  draft: boolean;
  merged_at: string | null;
}
interface ReviewJson {
  state: string;
  body: string | null;
  commit_id: string;
  submitted_at: string;
  user: { login: string } | null;
}
interface CommentJson {
  id: number;
  body: string;
  path?: string;
  line?: number | null;
  commit_id?: string;
  created_at: string;
  user: { login: string } | null;
}

class GhError extends Error {
  readonly status: number | undefined;
  constructor(message: string, status: number | undefined) {
    super(message);
    this.status = status;
  }
}

/** Calls the GitHub REST API through gh; a JSON body goes on standard input. */
async function api<T = unknown>(
  cwd: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<T> {
  const args = ["api", "--method", method, path, "-H", "Accept: application/vnd.github+json"];
  if (body !== undefined) args.push("--input", "-");
  const r = await run("gh", args, {
    cwd,
    ...(body === undefined ? {} : { input: JSON.stringify(body) }),
  }).catch((e: NodeJS.ErrnoException) => {
    if (e.code === "ENOENT")
      throw new Error("GitHub モードには gh が要ります（gh auth login まで）");
    throw e;
  });
  if (r.code !== 0) {
    const status = Number(/HTTP (\d{3})/.exec(r.stderr)?.[1]) || undefined;
    let detail = r.stderr.trim();
    try {
      const j = JSON.parse(r.stdout) as { message?: string; errors?: { message?: string }[] };
      detail = [j.message, ...(j.errors ?? []).map((e) => e.message)].filter(Boolean).join(": ");
    } catch {}
    throw new GhError(`GitHub ${method} ${path}: ${detail}`, status);
  }
  return (r.stdout.trim() === "" ? undefined : JSON.parse(r.stdout)) as T;
}

/** Every page of a list endpoint. */
async function all<T>(cwd: string, path: string): Promise<T[]> {
  const out: T[] = [];
  for (let page = 1; ; page++) {
    const sep = path.includes("?") ? "&" : "?";
    const items = await api<T[]>(cwd, "GET", `${path}${sep}per_page=100&page=${page}`);
    out.push(...items);
    if (items.length < 100) return out;
  }
}

const KINDS: Record<string, ReviewKind> = {
  APPROVED: "approve",
  CHANGES_REQUESTED: "request-changes",
  COMMENTED: "comment",
};

/** A review as Cupola reads it; the marker stands in for approve on one's own pull request. */
function readReview(r: ReviewJson): Review | undefined {
  let kind = KINDS[r.state];
  if (!kind) return undefined;
  const body = String(r.body ?? "");
  const marked = /<!-- cupola:(approve|request-changes) -->/.exec(body)?.[1] as
    | ReviewKind
    | undefined;
  if (marked) kind = marked;
  const scenario = /<!-- cupola:scenario=(\d+) -->/.exec(body)?.[1];
  // The words Cupola writes in place of an empty review are no person's comment.
  const text = body.includes(MARK("no-text")) ? "" : body.replace(MARKS, "").trim();
  if (kind === "comment" && text === "") return undefined; // the shell of inline comments
  return {
    kind,
    text,
    ...(scenario ? { scenario: Number(scenario) } : {}),
    commit: r.commit_id,
    by: r.user?.login ?? "unknown",
    at: r.submitted_at,
  };
}

/** GitHub mode: cases are Issues, reviews are pull request reviews. */
export async function githubHost(root: string): Promise<Host> {
  const slug = slugOf(await git(root, ["remote", "get-url", "origin"]));
  if (!slug) throw new Error("origin から GitHub のリポジトリがわかりません");
  const repo = `repos/${slug}`;
  const owner = slug.split("/")[0];

  const pullOf = async (epic: EpicRef): Promise<Pull | undefined> => {
    const head = encodeURIComponent(`${owner}:${branchOf(epic)}`);
    return (await api<Pull[]>(root, "GET", `${repo}/pulls?state=all&head=${head}`))[0];
  };
  const mustPull = async (epic: EpicRef) => {
    const pr = await pullOf(epic);
    if (!pr) throw new Error(`${branchOf(epic)} の PR がありません（cupola wait で開きます）`);
    return pr;
  };

  return {
    async addCase(text) {
      const first = text.trim().split("\n")[0] ?? "";
      const title = first.length > 80 ? `${first.slice(0, 79)}…` : first;
      const issue = await api<{ number: number }>(root, "POST", `${repo}/issues`, {
        title,
        body: text,
      });
      return issue.number;
    },
    async readCase(n) {
      const issue = await api<{ body: string | null; title: string; pull_request?: unknown }>(
        root,
        "GET",
        `${repo}/issues/${n}`,
      );
      if (issue.pull_request) throw new Error(`#${n} は Issue ではなく PR です`);
      return String(issue.body ?? "").trim() || String(issue.title);
    },
    async reviews(epic) {
      const pr = await pullOf(epic);
      if (!pr) return [];
      const reviews = (await all<ReviewJson>(root, `${repo}/pulls/${pr.number}/reviews`))
        .map(readReview)
        .filter((r): r is Review => r !== undefined);
      // Inline comments belong to the review round they were written in.
      const inline = (await all<CommentJson>(root, `${repo}/pulls/${pr.number}/comments`)).map(
        (c): Review => ({
          kind: "comment",
          text: `${c.path}${c.line ? `:${c.line}` : ""}: ${String(c.body).trim()}`,
          commit: c.commit_id ?? "",
          by: c.user?.login ?? "unknown",
          at: c.created_at,
        }),
      );
      return [...reviews, ...inline];
    },
    async addReview(epic, review) {
      const pr = await mustPull(epic);
      const marks =
        review.scenario === undefined ? "" : `\n\n${MARK(`scenario=${review.scenario}`)}`;
      const event = {
        comment: "COMMENT",
        approve: "APPROVE",
        "request-changes": "REQUEST_CHANGES",
      }[review.kind];
      const post = (ev: string, body: string) =>
        api(root, "POST", `${repo}/pulls/${pr.number}/reviews`, {
          commit_id: review.commit,
          event: ev,
          body,
        });
      // GitHub wants words with a review; an empty one gets a line that Cupola reads as none.
      const words = review.text || `${review.kind}（cupola）\n\n${MARK("no-text")}`;
      try {
        await post(event, words + marks);
      } catch (e) {
        // GitHub refuses approve and request changes on one's own pull request: say it in a comment.
        if (!(e instanceof GhError) || e.status !== 422 || !closes(review)) throw e;
        await post("COMMENT", `${words}\n\n${MARK(review.kind)}${marks}`);
      }
    },
    async show(view) {
      const body = `${view.brief?.trim() || "（ブリーフはまだありません）"}\n\n${MARK("brief")}`;
      let pr = await pullOf(view.epic);
      if (!pr && view.merged) return undefined;
      if (!pr) {
        const create = (draft: boolean) =>
          api<Pull>(root, "POST", `${repo}/pulls`, {
            title: view.title,
            head: view.branch,
            base: view.base,
            body,
            draft,
          });
        try {
          pr = await create(!view.ready);
        } catch (e) {
          // Draft pull requests are not offered on every plan.
          if (!(e instanceof GhError) || !/draft/i.test(e.message)) throw e;
          pr = await create(false);
        }
      } else if (pr.state === "open" && (pr.body ?? "").trim() !== body.trim()) {
        await api(root, "PATCH", `${repo}/pulls/${pr.number}`, { body });
      }
      // One status comment per pull request, edited only when what it says changes.
      const status = `${view.status}\n\n${MARK("status")}`;
      const comments = await all<CommentJson>(root, `${repo}/issues/${pr.number}/comments`);
      const mine = comments.find((c) => String(c.body).includes(MARK("status")));
      if (!mine) await api(root, "POST", `${repo}/issues/${pr.number}/comments`, { body: status });
      else if (String(mine.body).trim() !== status.trim()) {
        await api(root, "PATCH", `${repo}/issues/comments/${mine.id}`, { body: status });
      }
      if (view.ready && pr.state === "open" && pr.draft) {
        // Leaving draft has no REST endpoint; gh's own command does it.
        const r = await run("gh", ["pr", "ready", String(pr.number), "--repo", slug], {
          cwd: root,
        });
        if (r.code !== 0)
          throw new Error(`PR #${pr.number} を下書きから外せませんでした: ${r.stderr.trim()}`);
      }
      return pr.html_url;
    },
    async merged(epic) {
      return Boolean((await pullOf(epic))?.merged_at);
    },
    async merge(epic, tip) {
      const pr = await mustPull(epic);
      await api(root, "PUT", `${repo}/pulls/${pr.number}/merge`, {
        sha: tip,
        merge_method: "merge",
      });
    },
  };
}

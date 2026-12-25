import { titleOf } from "../core/case.ts";
import { run } from "../exec.ts";
import { git } from "../git.ts";
import { t } from "../say.ts";
import type { Heard, Host } from "./host.ts";

const MARK = (key: string) => `<!-- cupola:${key} -->`;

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
  id: number;
  state: string;
  body: string | null;
  commit_id: string;
  submitted_at: string;
  user: { login: string; type?: string } | null;
}
interface CommentJson {
  id: number;
  body: string;
  path?: string;
  line?: number | null;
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
      throw new Error(
        t(
          "GitHub mode needs gh (signed in with gh auth login)",
          "GitHub モードには gh が要ります（gh auth login まで）",
        ),
      );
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

/** A review given on the pull request, as what the person said. */
function readReview(r: ReviewJson): Heard | undefined {
  const text = String(r.body ?? "").trim();
  const from = { by: r.user?.login ?? "unknown", at: r.submitted_at, ref: `review-${r.id}` };
  // Only a person agrees or sends back; what a bot has to say is words like any other.
  if (r.user?.type === "Bot")
    return text === "" ? undefined : { said: { kind: "comment", text }, ...from };
  if (r.state === "APPROVED")
    return { said: { kind: "approve", text, version: r.commit_id }, ...from };
  if (r.state === "CHANGES_REQUESTED") return { said: { kind: "request-changes", text }, ...from };
  // The shell of inline comments says nothing itself.
  if (r.state === "COMMENTED" && text !== "") return { said: { kind: "comment", text }, ...from };
  return undefined;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** GitHub mode: cases are Issues; reviews given on the pull request are taken in. */
export async function githubHost(root: string): Promise<Host> {
  const slug = slugOf(await git(root, ["remote", "get-url", "origin"]));
  if (!slug)
    throw new Error(
      t(
        "The GitHub repository cannot be told from origin",
        "origin から GitHub のリポジトリがわかりません",
      ),
    );
  const repo = `repos/${slug}`;
  const owner = slug.split("/")[0];

  const pullOf = async (branch: string, closed = false): Promise<Pull | undefined> => {
    const head = encodeURIComponent(`${owner}:${branch}`);
    const pulls = await api<Pull[]>(root, "GET", `${repo}/pulls?state=all&head=${head}`);
    // One closed without merging was given up: the branch made again gets a new one.
    const live = pulls.find((p) => p.state === "open") ?? pulls.find((p) => p.merged_at);
    return live ?? (closed ? pulls[0] : undefined);
  };
  const mustPull = async (branch: string) => {
    const pr = await pullOf(branch);
    if (!pr)
      throw new Error(
        t(
          `${branch} has no pull request (cupola wait opens it)`,
          `${branch} の PR がありません（cupola wait で開きます）`,
        ),
      );
    return pr;
  };

  /** One status comment per pull request, edited only when what it says changes. */
  const say = async (pr: Pull, text: string) => {
    const status = `${text}\n\n${MARK("status")}`;
    const comments = await all<CommentJson>(root, `${repo}/issues/${pr.number}/comments`);
    const mine = comments.find((c) => String(c.body).includes(MARK("status")));
    if (!mine) await api(root, "POST", `${repo}/issues/${pr.number}/comments`, { body: status });
    else if (String(mine.body).trim() !== status.trim()) {
      await api(root, "PATCH", `${repo}/issues/comments/${mine.id}`, { body: status });
    }
  };

  /** GitHub closes a case by itself only for a merge into the default branch. */
  const closeCase = async (n: number) => {
    const { state } = await api<{ state: string }>(root, "GET", `${repo}/issues/${n}`);
    if (state !== "open") return;
    const body = { state: "closed", state_reason: "completed" };
    await api(root, "PATCH", `${repo}/issues/${n}`, body);
  };

  return {
    async addCase(text) {
      const title = titleOf(text);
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
      if (issue.pull_request)
        throw new Error(
          t(`#${n} is a pull request, not an Issue`, `#${n} は Issue ではなく PR です`),
        );
      const body = String(issue.body ?? "").trim();
      const title = String(issue.title).trim();
      // A title Cupola gave says only what the text does; one a person gave may say more.
      return body === "" || titleOf(body) === title ? body || title : `${title}\n\n${body}`;
    },
    async incoming(branch, also) {
      const pr = await pullOf(branch, also?.closed);
      if (!pr) return [];
      const reviews = (await all<ReviewJson>(root, `${repo}/pulls/${pr.number}/reviews`))
        .map(readReview)
        .filter((r): r is Heard => r !== undefined);
      const inline = (await all<CommentJson>(root, `${repo}/pulls/${pr.number}/comments`)).map(
        (c): Heard => ({
          said: {
            kind: "comment",
            text: `${c.path}${c.line ? `:${c.line}` : ""}: ${String(c.body).trim()}`,
          },
          by: c.user?.login ?? "unknown",
          at: c.created_at,
          ref: `comment-${c.id}`,
        }),
      );
      return [...reviews, ...inline];
    },
    async show(view) {
      const parts = [
        view.brief?.trim() || t("(There is no brief yet)", "（ブリーフはまだありません）"),
      ];
      if (view.meets !== undefined) parts.push(`Closes #${view.meets}`);
      const body = [...parts, MARK("brief")].join("\n\n");
      let pr = await pullOf(view.branch);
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
      await say(pr, view.status);
      if (view.merged && view.meets !== undefined) await closeCase(view.meets);
      if (view.ready && pr.state === "open" && pr.draft) {
        // Leaving draft has no REST endpoint; gh's own command does it.
        const r = await run("gh", ["pr", "ready", String(pr.number), "--repo", slug], {
          cwd: root,
        });
        if (r.code !== 0)
          throw new Error(
            t(
              `Pull request #${pr.number} could not be marked ready: ${r.stderr.trim()}`,
              `PR #${pr.number} を下書きから外せませんでした: ${r.stderr.trim()}`,
            ),
          );
      }
      return pr.html_url;
    },
    async find(branch) {
      return (await pullOf(branch))?.html_url;
    },
    async hold(branch) {
      const pr = await pullOf(branch);
      if (pr?.state !== "open" || pr.draft) return;
      const args = ["pr", "ready", String(pr.number), "--undo", "--repo", slug];
      const r = await run("gh", args, { cwd: root });
      // Draft pull requests are not offered on every plan.
      if (r.code !== 0 && !/draft/i.test(r.stderr))
        throw new Error(
          t(
            `Pull request #${pr.number} could not be made a draft again: ${r.stderr.trim()}`,
            `PR #${pr.number} を下書きに戻せませんでした: ${r.stderr.trim()}`,
          ),
        );
    },
    async retire(branch, status) {
      const pr = await pullOf(branch);
      if (pr?.state !== "open") return;
      await say(pr, status);
      await api(root, "PATCH", `${repo}/pulls/${pr.number}`, { state: "closed" });
    },
    async merged(branch) {
      return Boolean((await pullOf(branch))?.merged_at);
    },
    async mayMerge(branch) {
      let told = false;
      for (let unknown = 0; ; ) {
        const { number } = await mustPull(branch);
        type Detail = { mergeable_state?: string; head: { sha: string } };
        const pr = await api<Detail>(root, "GET", `${repo}/pulls/${number}`);
        // GitHub works it out after a push, and says so until it has.
        if (pr.mergeable_state === "unknown" && unknown++ < 10) {
          await sleep(1000);
          continue;
        }
        if (pr.mergeable_state !== "blocked") return;
        type Runs = { check_runs: { name: string; status: string; conclusion: string | null }[] };
        const at = `${repo}/commits/${pr.head.sha}`;
        const { check_runs: runs } = await api<Runs>(root, "GET", `${at}/check-runs?per_page=100`);
        const { state } = await api<{ state: string; statuses?: unknown[] }>(
          root,
          "GET",
          `${at}/status`,
        ).then((s) => (s.statuses?.length ? s : { state: "none" }));
        const going = runs.filter((r) => r.status !== "completed").map((r) => r.name);
        if (going.length === 0 && state !== "pending") {
          const bad = runs.filter((r) => ["failure", "timed_out"].includes(r.conclusion ?? ""));
          const names = bad.map((r) => r.name).join(", ");
          throw new Error(
            t(
              `GitHub does not let PR ${number} be merged${names ? `: ${names} failed` : " (such as for a review or a check it requires)"}`,
              `GitHub が PR ${number} のマージを止めています${names ? `: ${names} が通っていません` : "（必須のレビューや検査など）"}`,
            ),
          );
        }
        if (!told)
          console.log(
            t(
              `Waiting for the checks on GitHub: ${going.join(", ")}`,
              `GitHub の検査が終わるのを待っています: ${going.join(", ")}`,
            ),
          );
        told = true;
        await sleep(10_000);
      }
    },
    async merge(branch, tip) {
      const pr = await mustPull(branch);
      await api(root, "PUT", `${repo}/pulls/${pr.number}/merge`, {
        sha: tip,
        merge_method: "merge",
      });
    },
  };
}

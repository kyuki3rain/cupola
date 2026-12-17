import { gh, withBody } from "../host/github.js";

/**
 * What the GitHub adapter needs of GitHub beyond `CodeHost` (which knows pull requests, not
 * conversations): its own comments on a pull request, the reviews, and the pull request's
 * history (who closed it, who put a label on or took it off). People's comments and reactions are
 * never read as input. Kept as a small interface so that tests fake it, and as `gh api` calls so that Cupola
 * still needs nothing but the GitHub CLI.
 */
export interface HostComment {
  /** The host's id for it. */
  id: string;
  author: string;
  /** A bot account (which no person can sign up as). */
  bot: boolean;
  body: string;
  at: string;
  /** What the host says the author is to the repository (`OWNER`, `MEMBER`, `NONE`, ...), when it does. */
  association?: string;
}

/** A review of a pull request. */
export interface HostReview {
  id: string;
  author: string;
  bot: boolean;
  /** GitHub's state: `CHANGES_REQUESTED`, `APPROVED`, `COMMENTED`, ... */
  state: string;
  body: string;
  /** When it was submitted. */
  at: string;
  association?: string;
}

/** One act in a pull request's history: closed, labeled, unlabeled, ... */
export interface HostEvent {
  id: string;
  /** GitHub's name for it: `closed`, `labeled`, `unlabeled`, ... */
  event: string;
  actor: string;
  bot: boolean;
  /** The label put on or taken off, for `labeled` and `unlabeled`. */
  label?: string;
  at: string;
}

export interface Forum {
  /** The comments on the pull request, oldest first. */
  comments(number: number): Promise<HostComment[]>;
  /** Adds a comment; returns its id. */
  post(number: number, body: string): Promise<string>;
  /** Replaces a comment's body. */
  edit(commentId: string, body: string): Promise<void>;
  /** The account Cupola runs as, when the host says. */
  account(): Promise<string | undefined>;
  /** The reviews of the pull request, oldest first. */
  reviews(number: number): Promise<HostReview[]>;
  /** The pull request's history, oldest first. */
  events(number: number): Promise<HostEvent[]>;
  /** Takes a label off the pull request; a label that is not there is no change. */
  removeLabel?(number: number, label: string): Promise<void>;
  /**
   * What a person is to the repository, for the ones whose association the host does not put on
   * what they did (labels, closing): undefined when the host cannot say.
   */
  association?(login: string): Promise<string | undefined>;
}

/** `gh api --jq` prints one compact JSON value per line. */
function lines<T>(out: string): T[] {
  return out === "" ? [] : out.split("\n").map((l) => JSON.parse(l) as T);
}

interface RawComment {
  id: number;
  login: string | null;
  type: string | null;
  body: string | null;
  at: string;
  association: string | null;
}

interface RawReview {
  id: number;
  login: string | null;
  type: string | null;
  state: string;
  body: string | null;
  at: string | null;
  association: string | null;
}

interface RawEvent {
  id: number;
  event: string;
  login: string | null;
  type: string | null;
  label: string | null;
  at: string;
}

/** The forum of the repository checked out at `dir` (`gh` fills `{owner}/{repo}` from its remote). */
export function ghForum(dir: string): Forum {
  const who = (r: { login: string | null; type: string | null }) => ({
    author: r.login ?? "",
    bot: r.type === "Bot",
  });
  return {
    async comments(number) {
      const out = await gh(dir, [
        "api",
        "--paginate",
        `repos/{owner}/{repo}/issues/${number}/comments`,
        "--jq",
        ".[] | {id, login: .user.login, type: .user.type, body, at: .created_at, association: .author_association}",
      ]);
      return lines<RawComment>(out).map((c) => ({
        id: String(c.id),
        ...who(c),
        body: c.body ?? "",
        at: c.at,
        ...(c.association ? { association: c.association } : {}),
      }));
    },
    async post(number, body) {
      return withBody(body, (file) =>
        gh(dir, [
          "api",
          `repos/{owner}/{repo}/issues/${number}/comments`,
          "-F",
          `body=@${file}`,
          "--jq",
          ".id",
        ]),
      );
    },
    async edit(commentId, body) {
      await withBody(body, (file) =>
        gh(dir, [
          "api",
          "-X",
          "PATCH",
          `repos/{owner}/{repo}/issues/comments/${commentId}`,
          "-F",
          `body=@${file}`,
        ]),
      );
    },
    async account() {
      // An app's token has no user of its own: then nobody can tell whose reaction is whose.
      return (await gh(dir, ["api", "user", "--jq", ".login"]).catch(() => "")) || undefined;
    },
    async reviews(number) {
      const out = await gh(dir, [
        "api",
        "--paginate",
        `repos/{owner}/{repo}/pulls/${number}/reviews`,
        "--jq",
        ".[] | {id, login: .user.login, type: .user.type, state, body, at: .submitted_at, association: .author_association}",
      ]);
      return lines<RawReview>(out).map((r) => ({
        id: String(r.id),
        ...who(r),
        state: r.state,
        body: r.body ?? "",
        at: r.at ?? "",
        ...(r.association ? { association: r.association } : {}),
      }));
    },
    async events(number) {
      const out = await gh(dir, [
        "api",
        "--paginate",
        `repos/{owner}/{repo}/issues/${number}/events`,
        "--jq",
        ".[] | {id, event, login: .actor.login, type: .actor.type, label: .label.name, at: .created_at}",
      ]);
      return lines<RawEvent>(out).map((e) => ({
        id: String(e.id),
        event: e.event,
        actor: e.login ?? "",
        bot: e.type === "Bot",
        ...(e.label ? { label: e.label } : {}),
        at: e.at,
      }));
    },
    async removeLabel(number, label) {
      await gh(
        dir,
        [
          "api",
          "-X",
          "DELETE",
          `repos/{owner}/{repo}/issues/${number}/labels/${encodeURIComponent(label)}`,
        ],
        (code, stderr) => code !== 0 && /not found|404/i.test(stderr),
      );
    },
    async association(login) {
      // Labels and closes carry no association: what the login may do on the repository stands for it.
      try {
        const permission = await gh(dir, [
          "api",
          `repos/{owner}/{repo}/collaborators/${encodeURIComponent(login)}/permission`,
          "--jq",
          ".permission",
        ]);
        return ["admin", "maintain", "write"].includes(permission) ? "COLLABORATOR" : "NONE";
      } catch {
        return undefined;
      }
    },
  };
}

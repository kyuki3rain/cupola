import { join } from "node:path";
import type { Config } from "./config.js";
import { byReviewer, trusted } from "./feedback.js";
import { parseFrontMatter } from "./frontmatter.js";
import { git } from "./git.js";
import type { Author, Change, CodeHost, Reaction, ReactionKind } from "./host/host.js";
import type { Tree } from "./tree.js";
import { runDir, WorkError } from "./work.js";

/**
 * The reactions of a work at its gate (comment, try, No-Go), wherever they
 * were given: on the change, through the host's adapter, or in a session,
 * kept as files in `.cupola/runs/<work>/reactions/` until a gate processes
 * them. They are processed only at a gate of the epic (start, acceptance, release); what comes outside one
 * waits for the next. Card answers are not here: they are recorded in the
 * card files.
 */

export const REACTION_KINDS: ReactionKind[] = ["comment", "try", "no-go"];

/** Where a session's reactions to a work are kept until a gate processes them. */
export function reactionsDir(id: string): string {
  return join(runDir(id), "reactions");
}

/** How a session's reaction is named among the host's: `session:<n>`. */
export const SESSION = "session:";

/**
 * The reactions given in a session, from their files. A file exists until a
 * gate processes it, so none of them is answered.
 */
export async function sessionReactions(tree: Tree, id: string): Promise<Reaction[]> {
  const dir = reactionsDir(id);
  const out: Reaction[] = [];
  for (const file of (await tree.list(dir)).filter((f) => f.endsWith(".md"))) {
    const where = join(dir, file);
    const { data, body } = parseFrontMatter((await tree.read(where)) ?? "", where);
    const kind = String(data.type ?? "") as ReactionKind;
    if (data.kind !== "reaction" || typeof data.reaction !== "number")
      throw new WorkError(`${where}: not a reaction`);
    if (!REACTION_KINDS.includes(kind))
      throw new WorkError(`${where}: type is ${REACTION_KINDS.join(", ")}, not ${kind}`);
    out.push({
      id: `${SESSION}${data.reaction}`,
      author: String(data.who ?? ""),
      association: "SESSION",
      bot: false,
      at: data.at instanceof Date ? data.at.toISOString() : String(data.at ?? ""),
      kind,
      body: body.replace(/<!--[\s\S]*?-->/g, "").trim(),
      place: null,
      answered: false,
    });
  }
  return out.sort((a, b) => a.at.localeCompare(b.at));
}

/** The text of a session's reaction file (`templates/method-1/reaction.md`). */
export function reactionFile(n: number, kind: ReactionKind, who: string, at: string, body: string) {
  return `---\nkind: reaction\nmethod: 1\nreaction: ${n}\ntype: ${kind}\nwho: ${JSON.stringify(who)}\nat: ${JSON.stringify(at)}\n---\n\n${body.trim()}\n`;
}

/** What the host's reactions are, or why they could not be read. */
export interface HostReactions {
  reactions: Reaction[];
  /** Set when the host could not give them (too many remarks): none of them is processed. */
  unread?: string;
}

/**
 * People's reactions on a change: from someone the configuration trusts,
 * neither a bot nor the configured reviewer (whose remarks are the review
 * phase's). Anyone else's are never acted on.
 */
export async function hostReactions(
  host: CodeHost,
  change: Change,
  config: Config,
): Promise<HostReactions> {
  const { reviewer } = config.review;
  const ok = (a: Author) => trusted(a, reviewer, config.trust);
  try {
    const all = await host.reactions(change.number, ok);
    return { reactions: all.filter((r) => !r.bot && ok(r) && !byReviewer(r, reviewer)) };
  } catch (error) {
    return { reactions: [], unread: (error as Error).message };
  }
}

/** A reaction as a status lists it. */
export interface Pending {
  id: string;
  kind: ReactionKind;
  who: string;
  at: string;
}

export function pendingOf(reactions: Reaction[]): Pending[] {
  return reactions
    .filter((r) => !r.answered)
    .map((r) => ({ id: r.id, kind: r.kind, who: r.author, at: r.at }));
}

/**
 * The comments a No-Go takes in with its own words: those given since the
 * last No-Go was processed (answered or not), for they are what this gate
 * said. A No-Go with no words and none of these has no content.
 */
export function gateComments(reactions: Reaction[]): Reaction[] {
  const last = reactions
    .filter((r) => r.kind === "no-go" && r.answered)
    .map((r) => r.at)
    .sort()
    .at(-1);
  return reactions.filter((r) => r.kind === "comment" && (last === undefined || r.at > last));
}

/** The branch a try of a work is built on: an internal convention of `cupola-try`. */
export function tryBranch(id: string, n: number): string {
  return `${TRY_PREFIX}${id}/${n}`;
}

const TRY_PREFIX = "cupola-try/";

/** The tries of a work on origin, by number, oldest first. */
export async function triesOf(root: string, id: string): Promise<number[]> {
  let out: string;
  try {
    out = await git(root, ["ls-remote", "--heads", "origin", `refs/heads/${TRY_PREFIX}${id}/*`]);
  } catch {
    return [];
  }
  const prefix = `refs/heads/${TRY_PREFIX}${id}/`;
  return out
    .split("\n")
    .map((l) => l.split("\t")[1] ?? "")
    .filter((ref) => ref.startsWith(prefix))
    .map((ref) => Number(ref.slice(prefix.length)))
    .filter((n) => Number.isInteger(n) && n > 0)
    .sort((a, b) => a - b);
}

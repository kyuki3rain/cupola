/** A change (pull request) on the code host, as Cupola needs it. */
export interface Change {
  number: number;
  /** The host's name for the change: a web address on a host that has pages, `<repo>#<n>` on one that does not. */
  url: string;
  /** Its title. */
  title?: string;
  state: "open" | "closed" | "merged";
  draft: boolean;
  /** The commit at the head of the change, when the host says. */
  head?: string;
}

/** Who wrote something on the code host. */
export interface Author {
  author: string;
  /** The author's association with the repository, as the host names it (e.g. `OWNER`, `NONE`). */
  association: string;
  /** The author is a bot account (which no person can sign up as). */
  bot: boolean;
}

/** One remark, with who wrote it and when. */
export interface Remark extends Author {
  body: string;
  at: string;
}

/**
 * Feedback on a change: a remark, on a line or on the whole change, and the
 * replies that followed it. It is open until settled; settling it is the
 * answer that closes it (a fix, a reason it is declined, where it is already
 * answered). Feedback that goes to a human is answered but left open.
 */
export interface Feedback extends Remark {
  /** The host's id for it, unique across the host. */
  id: string;
  /** The line it is on; none for a remark on the whole change. */
  place: { path: string; line: number | null } | null;
  replies: Remark[];
  open: boolean;
  /** The latest remark in it is Cupola's answer: nothing new to answer until someone else writes. */
  answered: boolean;
}

/**
 * What a person can say on a change at a gate, as Cupola reads it: a comment
 * (answered, never acted on), a try (`cupola-try` builds the variants it names
 * and answers with a comparison), or a No-Go (the change goes back). Going on
 * is merging; it is no reaction.
 */
export type ReactionKind = "comment" | "try" | "no-go";

/**
 * One reaction on a change, as the host's adapter reads it: who gave it,
 * when, what kind, its words, and where. It is answered once Cupola replied to
 * it (or someone closed it on the host): what is answered waits for nothing.
 */
export interface Reaction extends Author {
  /** The host's id for it, unique across the host. */
  id: string;
  at: string;
  kind: ReactionKind;
  /** Its words; empty for a No-Go given without any. */
  body: string;
  /** The line it is on; none for one on the whole change. */
  place: { path: string; line: number | null } | null;
  answered: boolean;
}

/** A review submitted on a change: how the reviewer answers a request. */
export interface Answer extends Author {
  at: string;
}

/** A CI check on a change. */
export interface Check {
  name: string;
  state: "pass" | "fail" | "pending" | "skipping" | "cancel";
}

/** How a person reaches a work's change on its host, for the texts that send them there. */
export interface Reach {
  /** Where they read it: its page, or the command that prints it. */
  read: string;
  /** How they merge it, as words that follow "and" or a comma: "merge it", or the command that does. */
  merge: string;
  /** Whether they can react on the change itself (comment, try, No-Go); else only in a session. */
  reactions: boolean;
}

/** A change on a host where people merge on the host itself, not through `cupola change merge`. */
export class MergedOnHost extends Error {}

/** The code host adapter. Skills reach the host only through the CLI. */
export interface CodeHost {
  /** The latest change whose head is the branch, in any state. */
  findChange(branch: string): Promise<Change | undefined>;
  /** Opens a change from the branch into the base, as a draft unless told otherwise. */
  openChange(opts: {
    branch: string;
    base: string;
    title: string;
    body: string;
    draft: boolean;
  }): Promise<Change>;
  /** The description of a change. */
  body(number: number): Promise<string>;
  /**
   * How a person reads, merges, and reacts on the change of a work item (with
   * `release`, an epic's release), for status texts: on a host with pages, its
   * page; on one without, the commands that do it.
   */
  reach(change: Change, work: string, opts?: { release?: boolean }): Promise<Reach>;
  /** Replaces the description of a change. */
  setBody(number: number, body: string): Promise<void>;
  /** Marks a draft change ready for review: its gate. */
  markReady(number: number): Promise<void>;
  /** Closes a change without merging it, with a comment saying why. Its branch is kept. */
  closeChange(number: number, comment: string): Promise<void>;
  /** Turns a change back into a draft, as when it is sent back. */
  markDraft(number: number): Promise<void>;
  /** Asks a reviewer (a login, or `copilot`) to review the change. */
  requestReview(number: number, reviewer: string): Promise<void>;
  /**
   * The change's feedback for the review phase, oldest first, and the reviews
   * submitted on it. What settles or answers feedback counts only when
   * `trusted` says its author may steer the work.
   */
  feedback(
    number: number,
    trusted: (a: Author) => boolean,
  ): Promise<{ feedback: Feedback[]; answers: Answer[] }>;
  /** Answers feedback; with `settle`, also closes it. */
  answer(number: number, id: string, body: string, settle: boolean): Promise<void>;
  /**
   * The reactions people gave on the change, oldest first, every kind and
   * author: the work decides whose count. A reply counts as answering one
   * only when `trusted` says its author may steer the work. A host that takes
   * no reactions gives none (its `reach` says so).
   */
  reactions(number: number, trusted: (a: Author) => boolean): Promise<Reaction[]>;
  /** Replies to a reaction, which answers it; it is not closed or resolved. */
  reply(number: number, id: string, body: string): Promise<void>;
  /** Whether the repository defines any CI at all, so that "no checks" can be told from "not started yet". */
  hasCi(): Promise<boolean>;
  /** The change's CI checks; empty when there are none. */
  checks(number: number): Promise<Check[]>;
  /**
   * Merges a ready change into its base as one commit, for a host where
   * people do not merge on the host itself (`cupola change merge`). Absent
   * where they do.
   */
  merge?(number: number): Promise<void>;
}

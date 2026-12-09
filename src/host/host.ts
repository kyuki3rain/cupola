/** A change (pull request) on the code host, as Cupola needs it. */
export interface Change {
  number: number;
  /** The host's name for the change: its web address. */
  url: string;
  /** Its title. */
  title?: string;
  /** Its description, when the host says. */
  body?: string;
  state: "open" | "closed" | "merged";
  draft: boolean;
  /** The commit at the head of the change, when the host says. */
  head?: string;
  /** Who opened it, when the host says. */
  author?: string;
  /**
   * Whether the host says it cannot be merged as it is because of a conflict with its base:
   * true or false when the host knows (it computes this lazily), absent when it does not.
   */
  conflicting?: boolean;
}

/**
 * The code host adapter's part of a change: finding it and opening it, and keeping it a draft
 * exactly while a person is wanted for something other than the change itself. Merges and closes
 * are read from git and the host by the core, never made here.
 */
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
  /** Replaces the title and the description of an open change. */
  updateChange(number: number, opts: { title: string; body: string }): Promise<void>;
  /** Closes a change that is not going to be merged. */
  closeChange(number: number): Promise<void>;
  /** Marks a draft change ready for review: its gate. */
  markReady(number: number): Promise<void>;
  /** Turns a change back into a draft. */
  markDraft(number: number): Promise<void>;
  /**
   * The text of a file on a branch as the remote has it (what a reviewer would see), or undefined
   * when there is no such file or branch. Optional: a host that cannot say shows no file contents.
   */
  readFile?(branch: string, path: string): Promise<string | undefined>;
  /** The address on the host where a file of a branch can be read, when it can be told. */
  fileUrl?(branch: string, path: string): Promise<string | undefined>;
  /** Which remote branches exist among the patterns (`*` stands for anything within a name, as in `spec/w/*`). */
  remoteBranches?(patterns: string[]): Promise<string[]>;
}

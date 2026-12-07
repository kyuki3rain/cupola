/** A change (pull request) on the code host, as Cupola needs it. */
export interface Change {
  number: number;
  /** The host's name for the change: its web address. */
  url: string;
  /** Its title. */
  title?: string;
  state: "open" | "closed" | "merged";
  draft: boolean;
  /** The commit at the head of the change, when the host says. */
  head?: string;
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
  /** Marks a draft change ready for review: its gate. */
  markReady(number: number): Promise<void>;
  /** Turns a change back into a draft. */
  markDraft(number: number): Promise<void>;
}

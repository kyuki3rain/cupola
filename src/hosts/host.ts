import type { Said } from "../core/flow.ts";

/** Something a person said on the host itself. */
export interface Heard {
  said: Said;
  by: string;
  at: string;
  /** Its id there, so that it is taken in once. */
  ref: string;
}

/** What an epic shows where people look: the pull request on GitHub, nothing locally. */
export interface EpicView {
  branch: string;
  base: string;
  title: string;
  brief: string | undefined;
  /** The case that is met once this is merged; none for a prototype, which never is. */
  meets: number | undefined;
  /** One short paragraph on where it stands and what anyone may do now. */
  status: string;
  /** Out of draft: its finish is agreed on, and it waits for the go-ahead to merge. */
  ready: boolean;
  /** Already in the base: only the status is brought up to date. */
  merged: boolean;
}

/**
 * Where people's words come in: cases and the queue live there; reviews are only taken in from
 * it, since the record is on the epic's branch. The core never knows which one it talks
 * to. What the AI writes always lives on the epic's branch, whatever the mode.
 */
export interface Host {
  addCase(text: string): Promise<number>;
  /** Everything the person wrote, the title included where a case has one of its own. */
  readCase(n: number): Promise<string>;
  /** Reviews given on the host itself (the pull request), even once it is `closed` if asked. */
  incoming(branch: string, also?: { closed: boolean }): Promise<Heard[]>;
  /** Makes the epic's window show the view; returns its address, if it has one. */
  show(view: EpicView): Promise<string | undefined>;
  /** The address of a branch's window, if it has one by now. */
  find(branch: string): Promise<string | undefined>;
  /** Takes back that a branch is ready to merge, until it is shown so again. */
  hold(branch: string): Promise<void>;
  /** Closes a branch's window, saying why, once nothing more is asked of people there. */
  retire(branch: string, status: string): Promise<void>;
  /** Whether the host says the branch was merged (git is asked separately). */
  merged(branch: string): Promise<boolean>;
  /** Waits for the checks the host asks for before a merge; throws when it would not take one. */
  mayMerge(branch: string): Promise<void>;
  /** Merges a branch into the base, both being still where they were seen. */
  merge(branch: string, tip: string, base: string, onto: string): Promise<void>;
}

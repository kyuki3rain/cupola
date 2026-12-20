import type { EpicRef } from "../core/epic.ts";
import type { Review } from "../core/review.ts";

/** What an epic shows where people look: the pull request on GitHub, nothing locally. */
export interface EpicView {
  epic: EpicRef;
  branch: string;
  base: string;
  title: string;
  brief: string | undefined;
  /** One short paragraph on where it stands and what anyone may do now. */
  status: string;
  /** Out of draft: refactored, green and waiting for the go-ahead to merge. */
  ready: boolean;
  /** Already in the base: only the status is brought up to date. */
  merged: boolean;
}

/**
 * Where people's words come in: cases and the queue live there; reviews are only taken in from
 * it, since the record of reviews is on the epic's branch. The core never knows which one it talks
 * to. What the AI writes always lives on the epic's branch, whatever the mode.
 */
export interface Host {
  addCase(text: string): Promise<number>;
  readCase(n: number): Promise<string>;
  /** Reviews given on the host itself (the pull request), to be taken into the record. */
  incoming(epic: EpicRef): Promise<Review[]>;
  /** Makes the epic's window show the view; returns its address, if it has one. */
  show(view: EpicView): Promise<string | undefined>;
  /** Whether the host says the epic was merged (git is asked separately). */
  merged(epic: EpicRef): Promise<boolean>;
  /** Merges the epic's branch into the base. */
  merge(epic: EpicRef, tip: string, base: string): Promise<void>;
}

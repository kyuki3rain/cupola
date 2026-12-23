import { parse, stringify } from "yaml";

export type ReviewKind = "comment" | "approve" | "request-changes";

/** A person's word in a review: a comment, or the approve / request changes that closes it. */
export interface Review {
  kind: ReviewKind;
  text: string;
  scenario?: number;
  /** The commit that was reviewed. */
  commit: string;
  by: string;
  at: string;
  /** The way it came in: the CLI, or the pull request's own review. */
  via: "cli" | "github";
  /** Its id where it came from, so that it is taken in once. */
  ref?: string;
}

export const closes = (r: Review) => r.kind !== "comment";

export function renderReview(r: Review): string {
  return stringify(r);
}

export function parseReview(source: string): Review {
  const r = parse(source) as Review | null;
  if (!r || !["comment", "approve", "request-changes"].includes(r.kind)) {
    throw new Error("レビューのファイルの形が違います");
  }
  return r;
}

const byTime = (a: Review, b: Review) => a.at.localeCompare(b.at);

/** The closing review of the given commit, if the review of that commit is closed. */
export function closingOf(reviews: Review[], commit: string): Review | undefined {
  return reviews
    .filter((r) => closes(r) && r.commit === commit)
    .sort(byTime)
    .at(-1);
}

/** The review round a closing review ends: the comments since the closing before it. */
export function roundOf(reviews: Review[], closing: Review): Review[] {
  const sorted = [...reviews].sort(byTime);
  const end = sorted.indexOf(closing);
  const start = sorted.slice(0, end).findLastIndex(closes) + 1;
  return sorted.slice(start, end + 1);
}

export type Stage =
  "creating" | "prototype" | "fixing" | "approved" | "building" | "reworking" | "merged";

export interface EpicFacts {
  sealed: boolean;
  merged: boolean;
  /** The agreed documents are on the epic's branch, so the work goes on there. */
  agreed: boolean;
  /** The last commit of the work (not a review file) on the branch the work is on now. */
  head: string;
  reviews: Review[];
}

/**
 * Where an epic stands, from facts alone. Until the documents are agreed on, the work is a
 * prototype: a request for changes on its head sends it back, an approve of its head is the
 * agreement. From then on it is built from the documents until it is merged; a request for changes
 * on what was built sends that back.
 */
export function stageOf(f: EpicFacts): Stage {
  if (f.merged) return "merged";
  if (!f.sealed) return "creating";
  const closing = closingOf(f.reviews, f.head)?.kind;
  if (f.agreed) return closing === "request-changes" ? "reworking" : "building";
  if (closing === "approve") return "approved";
  return closing === "request-changes" ? "fixing" : "prototype";
}

/** What the AI does after waiting: read the round and act on it. */
export function describeRound(round: Review[]): string {
  const closing = round.at(-1);
  if (!closing) return "";
  const head = closing.kind === "approve" ? "approve" : "request changes";
  const lines = [`${head}（${closing.by}, ${closing.at}）`];
  const comments = round.filter((r) => r.text.trim() !== "");
  if (comments.length > 0) lines.push("", "レビューコメント:");
  for (const c of comments) {
    const where = c.scenario === undefined ? "" : `[シナリオ ${c.scenario}] `;
    lines.push(`- ${where}${c.text.trim().replace(/\n/g, "\n  ")}`);
  }
  return lines.join("\n");
}

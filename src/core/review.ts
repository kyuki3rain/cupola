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
  const r = parse(source) as Review;
  if (!r || !["comment", "approve", "request-changes"].includes(r.kind)) {
    throw new Error("レビューのファイルの形が違います");
  }
  return { ...r, text: r.text ?? "", via: r.via ?? "cli" };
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

export type Stage = "creating" | "prototype" | "fixing" | "refactor" | "merged";

export interface EpicFacts {
  sealed: boolean;
  merged: boolean;
  /** The last commit of the epic's own work (not a review file). */
  head: string;
  reviews: Review[];
}

/**
 * Where an epic stands, from facts alone. Before any review it is a prototype; a request for
 * changes on its head sends it back to be fixed, and the next review round starts once the fix is
 * pushed; an approve moves it to refactoring until it is merged.
 */
export function stageOf(f: EpicFacts): Stage {
  if (f.merged) return "merged";
  if (!f.sealed) return "creating";
  const last = f.reviews.filter(closes).sort(byTime).at(-1);
  if (last?.kind === "approve") return "refactor";
  if (last?.kind === "request-changes" && last.commit === f.head) return "fixing";
  return "prototype";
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

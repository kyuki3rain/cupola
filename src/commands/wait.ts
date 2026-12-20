import { missingBriefHeadings } from "../core/epic.ts";
import { closingOf, describeRound, type Review, roundOf } from "../core/review.ts";
import {
  briefAt,
  type Ctx,
  type Facts,
  foundWorktree,
  resolveEpic,
  show,
  syncedFacts,
  worktreeOf,
} from "../epics.ts";
import { git, hasOrigin, isClean } from "../git.ts";
import { describeResult, green } from "../runner/run.ts";
import { testCheckout } from "./test.ts";

export const WAITING = 2;

/**
 * Hands the epic to people and waits for their answer. A review closed on the work as it stands
 * is printed at once, for the AI to act on. Otherwise the work must be green: a prototype waits for
 * its review to be closed and prints the round; a refactored epic leaves draft and waits to be
 * merged. Exits WAITING when the time is up, so the caller can simply wait again.
 */
export async function waitCommand(ctx: Ctx, epicArg: string | undefined, limitMs: number) {
  const epic = await resolveEpic(ctx, epicArg);
  const found = await foundWorktree(ctx, epic);
  if (found) {
    if (!(await isClean(found)))
      throw new Error(`${found} に未コミットの変更があります。コミットしてから待ってください`);
    if (await hasOrigin(found)) await git(found, ["push", "--quiet", "origin", "HEAD"]);
  }
  let f = await syncedFacts(ctx, epic);
  if (f.stage === "creating")
    throw new Error(`${epic.id} はまだエピックではありません（cupola epic）`);
  if (f.stage === "merged") return merged(ctx, f, "マージされています");

  const closed = closingOf(f.reviews, f.head);
  if (closed) return done(nextStep(f, closed));

  const wt = await worktreeOf(ctx, epic);
  const result = await testCheckout(ctx, wt);
  if (!green(result)) {
    console.log(describeResult(result));
    throw new Error("通らない例があるので、まだ人に渡せません");
  }
  const until = Date.now() + limitMs;
  const interval = ctx.config.mode === "github" ? 20000 : 2000;

  if (f.stage === "prototype") {
    const missing = missingBriefHeadings((await briefAt(ctx, f)) ?? "");
    if (missing.length > 0)
      throw new Error(`ブリーフに「${missing.join("」「")}」の見出しがありません`);
    const url = await show(ctx, f, "review");
    console.log(`レビューを待っています${url ? `: ${url}` : ""}`);
    for (;;) {
      const closing = closingOf(f.reviews, f.head);
      if (closing) return done(nextStep(f, closing));
      if (f.stage === "merged") return merged(ctx, f, "マージされています");
      if (Date.now() > until) return later();
      await sleep(interval);
      f = await syncedFacts(ctx, epic);
    }
  }

  // refactor: approved, refactored since, and green.
  const url = await show(ctx, f, "merge");
  console.log(`マージの合図を待っています${url ? `: ${url}` : ""}`);
  for (;;) {
    if (f.stage === "merged") return merged(ctx, f, "マージされました");
    if (Date.now() > until) return later();
    await sleep(interval);
    f = await syncedFacts(ctx, epic);
  }
}

/** The round closed on the work as it stands, and what the AI does with it. */
function nextStep(f: Facts, closing: Review): string {
  const round = describeRound(roundOf(f.reviews, closing));
  const then =
    closing.kind === "approve"
      ? "リファクターをコミットしてから、もう一度 cupola wait でマージの合図を待ちます"
      : "直しをコミットしてから、もう一度 cupola wait でレビューに出します";
  return `${round}\n\n${then}`;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** The epic is in the base: its window says so, then the wait is over. */
const merged = async (ctx: Ctx, f: Facts, text: string) => {
  await show(ctx, f, undefined);
  return done(text);
};
const done = (text: string) => {
  console.log(text);
  return 0;
};
const later = () => {
  console.log("時間切れで止めました。まだ待つなら、もう一度 cupola wait を打ちます");
  return WAITING;
};

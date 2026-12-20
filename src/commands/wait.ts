import { missingBriefHeadings } from "../core/epic.ts";
import { closingOf, describeRound, roundOf } from "../core/review.ts";
import {
  briefAt,
  type Ctx,
  type Facts,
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
 * Hands the epic to people and waits for their answer. A prototype waits for its review to be
 * closed and prints the round; a refactored epic is checked green, leaves draft and waits to be
 * merged. Exits WAITING when the time is up, so the caller can simply wait again.
 */
export async function waitCommand(ctx: Ctx, epicArg: string | undefined, timeoutSec: number) {
  const epic = await resolveEpic(ctx, epicArg);
  const wt = await worktreeOf(ctx, epic);
  if (!(await isClean(wt)))
    throw new Error(`${wt} に未コミットの変更があります。コミットしてから待ってください`);
  if (await hasOrigin(wt)) await git(wt, ["push", "--quiet", "origin", "HEAD"]);
  let f = await syncedFacts(ctx, epic);
  if (f.stage === "creating")
    throw new Error(`${epic.id} はまだエピックではありません（cupola epic）`);
  if (f.stage === "merged") return merged(ctx, f, "マージされています");
  if (f.stage === "fixing") {
    // The round is read again from the record, so whoever picks the fix up sees the same words.
    const last = closingOf(f.reviews, f.head);
    if (last) console.log(describeRound(roundOf(f.reviews, last)));
    return done("\n直しをコミットしてから、もう一度 cupola wait でレビューに出します");
  }
  const until = Date.now() + timeoutSec * 1000;
  const interval = ctx.config.mode === "github" ? 20000 : 2000;

  if (f.stage === "prototype") {
    const brief = (await briefAt(ctx, f)) ?? "";
    const missing = missingBriefHeadings(brief);
    if (missing.length > 0)
      throw new Error(`ブリーフに「${missing.join("」「")}」の見出しがありません`);
    const url = await show(ctx, f, "review");
    console.log(`レビューを待っています${url ? `: ${url}` : ""}`);
    const head = f.head;
    for (;;) {
      const closing = closingOf(f.reviews, head);
      if (closing) return done(describeRound(roundOf(f.reviews, closing)));
      if (f.stage === "merged") return merged(ctx, f, "マージされています");
      if (Date.now() > until) return later();
      await sleep(interval);
      f = await syncedFacts(ctx, epic);
    }
  }

  // refactor: the last review approved; ready once green.
  const result = await testCheckout(ctx, wt);
  if (!green(result)) {
    console.log(describeResult(result));
    throw new Error("テストが red なので、まだマージの合図を待てません");
  }
  const url = await show(ctx, f, "merge");
  console.log(`マージの合図を待っています${url ? `: ${url}` : ""}`);
  for (;;) {
    if (f.stage === "merged") return merged(ctx, f, "マージされました");
    if (Date.now() > until) return later();
    await sleep(interval);
    f = await syncedFacts(ctx, epic);
  }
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

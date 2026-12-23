import { agree, dropPrototype } from "../agreement.ts";
import { AFTER_AGREEMENT, branchOf, missingBriefHeadings, prototypeOf } from "../core/epic.ts";
import { closingOf, describeRound, type Review, roundOf } from "../core/review.ts";
import { statusText } from "../core/status.ts";
import {
  briefAt,
  type Ctx,
  documentChanges,
  type Facts,
  factsOf,
  foundWorktree,
  resolveEpic,
  show,
  syncedFacts,
  unexplained,
  workplaceOf,
  worktreeOf,
} from "../epics.ts";
import { isClean, publish } from "../git.ts";
import { describeResult, green } from "../runner/run.ts";
import { testCheckout } from "./test.ts";

export const WAITING = 2;

/**
 * Hands the epic to people and waits for their answer. A review closed on the work as it stands is
 * printed at once, for the AI to act on; an approve first takes the agreed documents to the epic's
 * branch. Otherwise the work must be green and every changed document explained: a prototype waits
 * for its review to be closed, what was built from the documents waits to be merged. Exits WAITING
 * when the time is up, so the caller can simply wait again.
 */
export async function waitCommand(ctx: Ctx, epicArg: string | undefined, limitMs: number) {
  const epic = await resolveEpic(ctx, epicArg);
  const found = await foundWorktree(ctx, (await factsOf(ctx, epic)).branch);
  if (found) {
    if (!(await isClean(found)))
      throw new Error(`${found} に未コミットの変更があります。コミットしてから待ってください`);
    await publish(found);
  }
  let f = await syncedFacts(ctx, epic);
  if (f.stage === "creating")
    throw new Error(`${epic.id} はまだエピックではありません（cupola epic）`);
  if (f.stage === "merged") return merged(ctx, f, "マージされています");

  const early = await answer(ctx, f);
  if (early) return done(early);
  await mustBeReady(ctx, f);

  const until = Date.now() + limitMs;
  const interval = ctx.config.mode === "github" ? 20000 : 2000;
  const url = await show(ctx, f, f.agreed ? "merge" : "review");
  const what = f.agreed ? "マージの合図" : "レビュー";
  console.log(`${what}を待っています${url ? `: ${url}` : ""}`);
  for (;;) {
    if (f.stage === "merged") return merged(ctx, f, "マージされました");
    const answered = await answer(ctx, f);
    if (answered) return done(answered);
    if (Date.now() > until) return later();
    await sleep(interval);
    f = await syncedFacts(ctx, epic);
  }
}

/** What people have said about the work as it stands, and what the AI does with it. */
async function answer(ctx: Ctx, f: Facts): Promise<string | undefined> {
  if (f.stage === "approved") return answer(ctx, await agree(ctx, f));
  if (f.agreed && !f.built) {
    // Here rather than with the agreement itself, so that a wait cut short in between is made good.
    await ctx.host.retire(prototypeOf(f.epic), statusText(f.stage, undefined, f.epic.id));
    // Told again until something is built, so that whoever picks the epic up knows where to start.
    const approve = f.reviews.filter((r) => r.kind === "approve").at(-1);
    const [epic, prototype] = [
      await worktreeOf(ctx, f.epic, branchOf(f.epic)),
      await foundWorktree(ctx, prototypeOf(f.epic)),
    ];
    return [
      approve ? round(f, approve) : "",
      "",
      `合意した文書を ${f.branch} に移しました。ここからは本実装です。`,
      `本実装のワークツリー: ${epic}`,
      ...(prototype ? [`見本のプロトタイプ: ${prototype}`] : []),
      "作ってコミットしたら、本実装のワークツリーでもう一度 cupola wait します",
    ].join("\n");
  }
  const closing = closingOf(f.reviews, f.head);
  if (closing?.kind !== "request-changes") return undefined;
  return `${round(f, closing)}\n\n直しをコミットしてから、もう一度 cupola wait で${f.agreed ? "マージの合図を待ちます" : "レビューに出します"}`;
}

const round = (f: Facts, closing: Review) => describeRound(roundOf(f.reviews, closing));

/** People are handed only what is green, with a brief that accounts for every changed document. */
async function mustBeReady(ctx: Ctx, f: Facts): Promise<void> {
  const result = await testCheckout(ctx, await workplaceOf(ctx, f));
  if (!green(result)) {
    console.log(describeResult(result));
    throw new Error("通らない例があるので、まだ人に渡せません");
  }
  const brief = (await briefAt(ctx, f)) ?? "";
  const missing = missingBriefHeadings(brief);
  if (missing.length > 0)
    throw new Error(`ブリーフに「${missing.join("」「")}」の見出しがありません`);
  const silent = unexplained(f, brief, await documentChanges(ctx, f));
  if (silent.length > 0) {
    const where = f.agreed ? `「${AFTER_AGREEMENT}」に` : "に";
    throw new Error(
      `文書の変更の理由がブリーフ${where}ありません（振る舞いの名前を添えて書いてください）:\n${silent
        .map((c) => `  ${c.id}: ${c.text}`)
        .join("\n")}`,
    );
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** The epic is in the base: its window says so, then the wait is over. */
const merged = async (ctx: Ctx, f: Facts, text: string) => {
  await show(ctx, f, undefined);
  await dropPrototype(ctx, f);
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

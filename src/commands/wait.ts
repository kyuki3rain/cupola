import { agree, dropPrototype } from "../agreement.ts";
import { branchOf, prototypeOf } from "../core/epic.ts";
import { closingOf, describeRound, roundOf } from "../core/review.ts";
import { statusText } from "../core/status.ts";
import {
  type Ctx,
  type Facts,
  foundWorktree,
  resolveEpic,
  show,
  syncedFacts,
  workplaceOf,
  worktreeOf,
} from "../epics.ts";
import { publish } from "../git.ts";
import { mustBeReady } from "../ready.ts";

export const WAITING = 2;

/**
 * Hands the epic to people and waits for their answer. A request for changes on the work as it
 * stands is printed at once, for the AI to act on. Otherwise the work must be ready, each time it
 * is new: an approve then takes the documents to the epic's branch, a prototype waits for its
 * review to be closed, what was built from the documents waits to be merged. Exits WAITING when
 * the time is up, so the caller can simply wait again.
 */
export async function waitCommand(ctx: Ctx, epicArg: string | undefined, limitMs: number) {
  const epic = await resolveEpic(ctx, epicArg);
  let f = await syncedFacts(ctx, epic);
  if (f.stage === "creating")
    throw new Error(`${epic.id} はまだエピックではありません（cupola epic）`);
  if (f.stage === "merged") return merged(ctx, f, "マージされています");

  const until = Date.now() + limitMs;
  const interval = ctx.config.mode === "github" ? 20000 : 2000;
  let ready: string | undefined;
  for (;;) {
    if (f.stage === "merged") return merged(ctx, f, "マージされました");
    const told = await tell(ctx, f);
    if (told) return done(told);
    const fresh = ready !== f.head;
    if (fresh) {
      await mustBeReady(ctx, f);
      // Only now, so that a pull request people may merge never shows what is not ready.
      await publish(await workplaceOf(ctx, f));
      ready = f.head;
    }
    if (f.stage === "approved") {
      f = await agree(ctx, f);
      continue;
    }
    if (fresh) {
      const url = await show(ctx, f, f.agreed ? "merge" : "review");
      const what = f.agreed ? "マージの合図" : "レビュー";
      console.log(`${what}を待っています${url ? `: ${url}` : ""}`);
    }
    if (Date.now() > until) return later();
    await sleep(interval);
    f = await syncedFacts(ctx, epic);
  }
}

/** What the AI has to act on before anything is asked of people, if there is something. */
async function tell(ctx: Ctx, f: Facts): Promise<string | undefined> {
  if (f.agreed && !f.built) {
    // Here rather than with the agreement itself, so that a wait cut short in between is made good.
    await ctx.host.retire(prototypeOf(f.epic), statusText(f.stage, undefined, f.epic.id));
    // Told again until something is built, so that whoever picks the epic up knows where to start.
    const { reviews } = await syncedFacts(ctx, f.epic);
    const approve = reviews.filter((r) => r.kind === "approve").at(-1);
    const late = approve ? reviews.filter((r) => r.at > approve.at) : [];
    const [epic, prototype] = [
      await worktreeOf(ctx, f.epic, branchOf(f.epic)),
      await foundWorktree(ctx, prototypeOf(f.epic)),
    ];
    return [
      approve ? describeRound(roundOf(reviews, approve)) : "",
      ...(late.length === 0
        ? []
        : ["", "approve のあとに届いたもの:", ...late.map((r) => `- ${r.kind}: ${r.text}`)]),
      "",
      `合意した文書を ${f.branch} に移しました。ここからは本実装です。`,
      `本実装のワークツリー: ${epic}`,
      ...(prototype ? [`見本のプロトタイプ: ${prototype}`] : []),
      "作ってコミットしたら、本実装のワークツリーでもう一度 cupola wait します",
    ].join("\n");
  }
  const closing = closingOf(f.reviews, f.head);
  if (closing?.kind !== "request-changes") return undefined;
  return `${describeRound(roundOf(f.reviews, closing))}\n\n直しをコミットしてから、もう一度 cupola wait で${f.agreed ? "マージの合図を待ちます" : "レビューに出します"}`;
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

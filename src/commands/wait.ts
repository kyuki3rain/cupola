import { loadBeta } from "../beta.ts";
import { captureOf } from "../core/epic.ts";
import { openQuestions } from "../core/flow.ts";
import {
  awaitsCapture,
  type Ctx,
  type Facts,
  factsOf,
  isBehind,
  perform,
  resolveEpic,
  show,
  syncedFacts,
  workplaceOf,
} from "../epics.ts";
import { publish } from "../git.ts";
import { describeNow } from "../now.ts";
import { dropPrototype } from "../prototype.ts";
import { mustBeReady } from "../ready.ts";
import { t } from "../say.ts";

export const WAITING = 2;

/**
 * Hands the epic to people and waits for them. What the AI has to act on is printed at once: words
 * to sort, or behavior to settle. Otherwise the newest version is made sure of, offered, and waited
 * on. Exits WAITING when the time is up, so the caller can simply wait again.
 */
export async function waitCommand(ctx: Ctx, epicArg: string | undefined, limitMs: number) {
  const epic = await resolveEpic(ctx, epicArg);
  let f = await syncedFacts(ctx, epic);
  if (!f.sealed)
    throw new Error(
      t(
        `${epic.id} is not an epic yet (cupola epic)`,
        `${epic.id} はまだエピックではありません（cupola epic）`,
      ),
    );
  if (f.merged) return merged(ctx, f, t("It is merged", "マージされています"));

  const until = Date.now() + limitMs;
  const interval = ctx.config.mode === "github" ? 20000 : 2000;
  let shown: string | undefined;
  for (;;) {
    if (f.merged) return merged(ctx, f, t("It has been merged", "マージされました"));
    // Neither the AI nor a question goes on before what was written down of today is in the base.
    const capture = isForAI(f) && f.state.unsorted.length === 0 && (await awaitsCapture(ctx, epic));
    if (!capture && (isForAI(f) || (await mustTakeIn(ctx, f)))) {
      await show(ctx, f);
      return done(await describeNow(ctx, f));
    }
    if (shown !== standing(f)) {
      if (f.state.stage !== "behavior" && f.state.offered !== f.head) {
        const version = f.head;
        await mustBeReady(ctx, f);
        await publish(await workplaceOf(ctx, f));
        f = await syncedFacts(ctx, epic);
        // Something was said, or the work moved, while the version was being made sure of.
        if (f.merged || isForAI(f) || f.head !== version) continue;
        f = await perform(ctx, f, { kind: "offer", version });
      }
      const url = await show(ctx, f);
      shown = standing(f);
      console.log(
        capture
          ? t(
              `Waiting for ${captureOf(epic)} to be accepted and merged into ${ctx.base}`,
              `${captureOf(epic)} が認められ、${ctx.base} にマージされるのを待っています`,
            )
          : `${t(`Waiting for ${waitedFor(f)}`, `${waitedFor(f)}を待っています`)}${url ? `: ${url}` : ""}`,
      );
      if (f.state.stage !== "behavior" && f.state.finish !== f.head)
        console.log(
          t(
            `To touch it: cupola try ${epic.id}\nIf this is it: cupola review ${epic.id} -a ${f.head.slice(0, 7)}`,
            `触る: cupola try ${epic.id}\nこれでよければ: cupola review ${epic.id} -a ${f.head.slice(0, 7)}`,
          ),
        );
      continue;
    }
    if (Date.now() > until) return later();
    await sleep(Math.min(interval, Math.max(0, until - Date.now()) + 1));
    f = await syncedFacts(ctx, epic);
  }
}

/** Nothing is asked of people now: the AI has words to sort or behavior to settle. */
const isForAI = ({ state }: Facts) =>
  state.unsorted.length > 0 || (state.stage === "behavior" && openQuestions(state).length === 0);

/** Agreed on, but the base has gone on: nobody can merge it until that is taken in. */
const mustTakeIn = async (ctx: Ctx, f: Facts) =>
  f.state.finish === f.head && (await isBehind(ctx, f));

/** What people are being asked, so that it is shown again when it changes. */
const standing = (f: Facts) =>
  [f.state.stage, f.head, f.state.offered, f.state.finish, openQuestions(f.state).length].join();

function waitedFor({ state, head }: Facts): string {
  const numbers = openQuestions(state)
    .map((q) => q.number)
    .join(", ");
  if (state.stage === "behavior") return t(`answers (${numbers})`, `問いの答え（${numbers}）`);
  if (state.stage === "use-case") return t("agreement to the use cases", "ユースケースの合意");
  return state.finish === head
    ? t("the word to merge", "マージの合図")
    : t("agreement to the finish", "仕上がりの合意");
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** The epic is in the base: its window says so, then the wait is over. */
const merged = async (ctx: Ctx, f: Facts, text: string) => {
  await show(ctx, f);
  await dropPrototype(ctx, await factsOf(ctx, f.epic));
  const more = (await loadBeta())?.afterMerge(ctx, f.epic.id);
  return done(more ? `${text}\n${more}` : text);
};
const done = (text: string) => {
  console.log(text);
  return 0;
};
const later = () => {
  console.log(
    t(
      "Stopped: the time is up. To go on waiting, run cupola wait again",
      "タイムアウトで止めました。まだ待つなら、もう一度 cupola wait を打ちます",
    ),
  );
  return WAITING;
};

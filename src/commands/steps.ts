import { epicOfBranch, parseEpicId } from "../core/epic.ts";
import { refusal, STAGES, type Stage } from "../core/flow.ts";
import {
  type Ctx,
  factsOf,
  perform,
  resolveEpic,
  show,
  syncedFacts,
  workplaceOf,
} from "../epics.ts";
import { currentBranch, fetch, git, publish } from "../git.ts";
import { describeNow, howToReply } from "../now.ts";
import { AEL, checkedOut, hasBehavior, mustBeFresh, mustHold, rewritten } from "../ready.ts";
import { t } from "../say.ts";

/** The acts that only record a step: the person's answers, and what the AI did between two waits. */

const mustSay = (text: string | undefined, usage: string): string => {
  if (text === undefined || text.trim() === "") throw new Error(usage);
  return text;
};

export async function answerCommand(
  ctx: Ctx,
  epicArg: string | undefined,
  question: number | undefined,
  text: string,
  agree: boolean | undefined,
): Promise<void> {
  if (question === undefined || (text.trim() === "" && agree === undefined))
    throw new Error(
      t(
        'cupola answer <number> "<answer>" [--yes | --no] [-e epic]',
        'cupola answer <番号> "<答え>" [--yes | --no] [-e エピック]',
      ),
    );
  const f = await syncedFacts(ctx, await resolveEpic(ctx, epicArg));
  if (agree !== undefined && !f.state.questions.find((q) => q.number === question)?.loosens)
    throw new Error(
      t(
        "--yes and --no are only for questions of whether a promise may be loosened",
        "--yes と --no は、約束を緩めてよいかの問いにだけ使います",
      ),
    );
  await perform(ctx, f, {
    kind: "answer",
    question,
    text,
    ...(agree === undefined ? {} : { agree }),
  });
  console.log(
    t(
      `${f.epic.id}: the answer to question ${question} is recorded`,
      `${f.epic.id}: 問い ${question} の答えを記録しました`,
    ),
  );
}

export async function askCommand(
  ctx: Ctx,
  epicArg: string | undefined,
  text: string,
  options: string[],
  loosens: boolean,
): Promise<void> {
  mustSay(
    text,
    t(
      'cupola ask "<question>" [--option "…"]… [--loosens]',
      'cupola ask "<問い>" [--option "…"]… [--loosens]',
    ),
  );
  const f = await syncedFacts(ctx, await resolveEpic(ctx, epicArg));
  const question = Math.max(0, ...f.state.questions.map((q) => q.number)) + 1;
  await perform(ctx, f, {
    kind: "ask",
    question,
    text,
    ...(options.length === 0 ? {} : { options }),
    ...(loosens ? { loosens } : {}),
  });
  const how = loosens ? t("--yes (or --no)", "--yes（または --no）") : t('"<answer>"', '"<答え>"');
  console.log(
    t(
      `Question ${question} is asked. To answer: cupola answer ${question} ${how} -e ${f.epic.id}`,
      `問い ${question} を出しました。答え方: cupola answer ${question} ${how} -e ${f.epic.id}`,
    ),
  );
}

export async function withdrawCommand(
  ctx: Ctx,
  epicArg: string | undefined,
  question: number | undefined,
  why: string | undefined,
): Promise<void> {
  const usage = t('cupola withdraw <number> -c "<reason>"', 'cupola withdraw <番号> -c "<理由>"');
  if (question === undefined) throw new Error(usage);
  const text = mustSay(why, usage);
  const f = await syncedFacts(ctx, await resolveEpic(ctx, epicArg));
  await perform(ctx, f, { kind: "withdraw", question, text });
  console.log(t(`Question ${question} is withdrawn`, `問い ${question} を取り下げました`));
}

export async function sortCommand(
  ctx: Ctx,
  epicArg: string | undefined,
  to: string | undefined,
  count: number | undefined,
  what: string | undefined,
  instead: boolean,
): Promise<void> {
  const usage = t(
    `cupola sort <none | ${STAGES.join(" | ")}> -n <how many you read> -c "<what you will do>"`,
    `cupola sort <none | ${STAGES.join(" | ")}> -n <読んだ件数> -c "<どうするか>"`,
  );
  if ((to !== "none" && !(STAGES as readonly string[]).includes(to ?? "")) || count === undefined)
    throw new Error(usage);
  const text = mustSay(what, usage);
  const f = await syncedFacts(ctx, await resolveEpic(ctx, epicArg));
  const stage = to as "none" | Stage;
  const after = await perform(ctx, f, {
    kind: "sort",
    to: stage,
    text,
    count,
    ...(instead ? { instead } : {}),
  });
  console.log(await describeNow(ctx, after));
}

/** Takes back the newest words, recorded by mistake; the epic then stands as before them. */
export async function unsayCommand(
  ctx: Ctx,
  epicArg: string | undefined,
  why: string | undefined,
): Promise<void> {
  const text = mustSay(why, t('cupola unsay -c "<reason>"', 'cupola unsay -c "<理由>"'));
  const f = await syncedFacts(ctx, await resolveEpic(ctx, epicArg));
  const words = f.state.unsorted.at(-1)?.text;
  const after = await perform(ctx, f, { kind: "unsay", text });
  await show(ctx, after);
  console.log(`${t("Taken back", "取り下げました")}: ${words}\n\n${await describeNow(ctx, after)}`);
}

export async function reopenCommand(
  ctx: Ctx,
  epicArg: string | undefined,
  why: string | undefined,
): Promise<void> {
  const text = mustSay(why, t('cupola reopen -c "<reason>"', 'cupola reopen -c "<理由>"'));
  const f = await syncedFacts(ctx, await resolveEpic(ctx, epicArg));
  console.log(await describeNow(ctx, await perform(ctx, f, { kind: "reopen", text })));
}

/** Fixes the behavior as it is: it holds together, and nothing fixed before is loosened unasked. */
export async function settleCommand(
  ctx: Ctx,
  epicArg: string | undefined,
  said: { loosens: boolean; keeps: boolean; asked?: string | undefined },
): Promise<void> {
  if (said.loosens && said.keeps)
    throw new Error(
      t("Give either --loosens or --keeps", "--loosens と --keeps はどちらか一つです"),
    );
  if (said.asked !== undefined && !said.loosens)
    throw new Error(
      t(
        '-c "<the person\'s words>" goes with --loosens',
        '-c "<人の言葉>" は --loosens と一緒に使います',
      ),
    );
  let f = await syncedFacts(ctx, await resolveEpic(ctx, epicArg));
  if (f.merged)
    throw new Error(t(`${f.epic.id} is merged already`, `${f.epic.id} はもうマージされています`));
  if (f.state.stage === "behavior" && !said.loosens && !said.keeps) {
    const files = await rewritten(ctx, f);
    if (files.length > 0)
      throw new Error(
        t(
          `Promises made before are rewritten: ${files.join(", ")}\nIf none is loosened, add --keeps; if one is, get a person's consent and add --loosens (with -c "<their words>" if they asked for just that already)`,
          `前に決めた約束を書き換えています: ${files.join(", ")}\n緩む約束が無ければ --keeps、あるなら人の了解をもらって --loosens を付けてください（もう頼まれていたことなら、-c "<その言葉>" も添えます）`,
        ),
      );
  }
  const act = {
    kind: "settle",
    version: f.head,
    loosens: said.loosens,
    ...(said.asked === undefined ? {} : { asked: said.asked }),
  } as const;
  // What only the record can refuse comes first: checking the behavior takes a while.
  const why = refusal(f.state, act, f.head);
  if (why) throw new Error(why);
  const wt = await checkedOut(ctx, f);
  await mustHold(ctx, wt);
  await mustBeFresh(ctx, wt);
  await publish(wt);
  // What was said while it was being checked is read first.
  f = await syncedFacts(ctx, f.epic);
  if (f.head !== act.version)
    throw new Error(
      t(
        "The version changed while it was being checked",
        "確かめている間にバージョンが変わりました",
      ),
    );
  const after = await perform(ctx, f, act);
  if (!(await hasBehavior(ctx, act.version)))
    console.log(
      t(
        `There is no ${AEL}, so this goes on as having no behavior written down`,
        `${AEL} が無いので、書いてあるふるまいは無いものとして進みます`,
      ),
    );
  console.log(await describeNow(ctx, after));
}

export async function statusCommand(ctx: Ctx, epicArg: string | undefined): Promise<void> {
  if (epicArg === undefined && !epicOfBranch(await currentBranch(ctx.here))) return overview(ctx);
  const f = await syncedFacts(ctx, await resolveEpic(ctx, epicArg));
  console.log(await describeNow(ctx, f));
  if (!f.sealed || f.merged) return;
  const wt = await workplaceOf(ctx, f);
  console.log(t(`Worktree: ${wt}`, `ワークツリー: ${wt}`));
  const url = await ctx.host.find(f.branch);
  if (url) console.log(`PR: ${url}`);
  const reply = howToReply(f);
  if (reply.length > 0)
    console.log(`\n${t("For people to reply", "人が返すには")}:\n${reply.join("\n")}`);
}

/** Every epic not merged yet, for whoever is in none of them. */
async function overview(ctx: Ctx): Promise<void> {
  await fetch(ctx.root);
  const refs = ["refs/heads/epic/", "refs/remotes/origin/epic/"];
  const names = await git(ctx.root, ["for-each-ref", "--format=%(refname:lstrip=-1)", ...refs]);
  const said: string[] = [];
  for (const name of [...new Set(names.split("\n"))].sort()) {
    const epic = parseEpicId(name);
    const f = epic && (await factsOf(ctx, epic).catch(() => undefined));
    if (f && !f.merged) said.push(await describeNow(ctx, f, true));
  }
  console.log(
    said.length > 0
      ? said.join("\n\n")
      : t(
          "No epic is under way. Start from the next case (cupola-epic)",
          "進んでいるエピックはありません。次のケースから始めます（cupola-epic）",
        ),
  );
}

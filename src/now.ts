import { branchOf, captureOf, prototypeOf } from "./core/epic.ts";
import { describeQuestion, describeWords, openQuestions, type Stage, toDoAt } from "./core/flow.ts";
import {
  awaitsCapture,
  type Ctx,
  type Facts,
  foundWorktree,
  isBehind,
  workplaceOf,
} from "./epics.ts";
import { t } from "./say.ts";

const stageName = (stage: Stage) =>
  ({
    "use-case": t("the use case stage", "ユースケースのステージ"),
    behavior: t("the behavior stage", "ふるまいのステージ"),
    finish: t("the finish stage", "仕上がりのステージ"),
  })[stage];

/** What a person types now, when the epic waits for one. */
export function howToReply({ state, epic, head }: Facts): string[] {
  if (state.unsorted.length > 0) return [];
  if (state.stage === "behavior")
    return openQuestions(state).map(
      (q) => `  cupola answer ${q.number} ${q.loosens ? "<--yes | --no>" : '"…"'} -e ${epic.id}`,
    );
  if (state.offered !== head) return [];
  if (state.stage === "finish" && state.finish === head) return [`  cupola merge ${epic.id}`];
  return [
    `  cupola review ${epic.id} -a ${head.slice(0, 7)}`,
    `  cupola review ${epic.id} -r -c "…"`,
  ];
}

/**
 * Where an epic stands and what the AI does next, from the record alone: whoever picks it up, in
 * whatever session, reads the same. The worktree to go on in is made, unless this is only a look.
 */
export async function describeNow(ctx: Ctx, f: Facts, look = false): Promise<string> {
  const { state, epic } = f;
  if (f.merged) return t(`${epic.id} is merged`, `${epic.id} はマージされています`);
  if (!f.sealed)
    return t(
      `${epic.id} is not an epic yet (cupola epic makes it one)`,
      `${epic.id} はまだエピックではありません（cupola epic でエピックになります）`,
    );
  const lines = [
    t(
      `${epic.id}: ${stageName(state.stage)} (version ${f.head.slice(0, 7)})`,
      `${epic.id}: ${stageName(state.stage)}（バージョン ${f.head.slice(0, 7)}）`,
    ),
  ];
  const answered = state.questions.filter((q) => q.state === "answered");
  if (state.stage === "behavior" && answered.length > 0)
    lines.push(
      "",
      t("Questions with an answer:", "答えのある問い:"),
      ...answered.map((q) => {
        const said = q.agree === undefined ? "" : q.agree ? t("Yes", "はい") : t("No", "いいえ");
        return `${describeQuestion(q)}\n   → ${[said, q.answer].filter((x) => x).join(t(". ", "。"))}`;
      }),
    );
  if (openQuestions(state).length > 0)
    lines.push(
      "",
      t("Questions waiting for an answer:", "答えを待っている問い:"),
      ...openQuestions(state).map(describeQuestion),
    );
  // Asked about beside the questions, or it would be asked only once those are answered.
  if (openQuestions(state).length > 0 && (await awaitsCapture(ctx, epic)))
    lines.push(
      "",
      t(
        `Also waiting to be accepted and merged into ${ctx.base}: ${captureOf(epic)}, today's behavior written down`,
        `これも、認められて ${ctx.base} にマージされるのを待っています: ${captureOf(epic)}（今の動きの書き起こし）`,
      ),
    );
  const todo = toDoAt(state.stage, f.events);
  if (todo.length > 0)
    lines.push(
      "",
      t("To be done at this stage:", "このステージで応えること:"),
      ...todo.map((t) => `- ${t}`),
    );
  if (state.unsorted.length > 0)
    lines.push(
      "",
      t(`What people said (${state.unsorted.length}):`, `人の言葉（${state.unsorted.length} 件）:`),
      describeWords(state.unsorted),
    );
  return [...lines, "", `${t("Next", "次")}: ${await nextOf(ctx, f, look)}`].join("\n");
}

async function nextOf(ctx: Ctx, f: Facts, look: boolean): Promise<string> {
  const { state, epic } = f;
  const wt = look
    ? ((await foundWorktree(ctx, f.branch)) ??
      t(
        `the worktree cupola status ${epic.id} makes`,
        `cupola status ${epic.id} が作るワークツリー`,
      ))
    : await workplaceOf(ctx, f);
  if (state.unsorted.length > 0)
    return t(
      `read every word, then sort them with cupola sort <none | use-case | behavior | finish> -n ${state.unsorted.length} -c "what you will do" (cupola-sort)`,
      `言葉を全部読み、cupola sort <none | use-case | behavior | finish> -n ${state.unsorted.length} -c "どうするか" で振り分けます（cupola-sort）`,
    );
  if (state.stage === "behavior") {
    if (openQuestions(state).length > 0)
      return t("wait for the answers with cupola wait", "cupola wait で答えを待ちます");
    if (await awaitsCapture(ctx, epic))
      return t(
        `with cupola wait, wait for a person to accept what was written down of today's behavior (${captureOf(epic)}) and for it to be merged into ${ctx.base}. Then merge ${ctx.base} into ${wt} (cupola-behavior)`,
        `今の動きの書き起こし（${captureOf(epic)}）を人が認め、${ctx.base} にマージされるのを、cupola wait で待ちます。マージされたら、${ctx.base} を ${wt} にマージします（cupola-behavior）`,
      );
    const prototype = await foundWorktree(ctx, prototypeOf(epic));
    // Such as what was just written down of the product as it is: the behavior starts from there.
    const behind = await isBehind(ctx, f);
    return [
      ...(behind
        ? [
            t(
              `${ctx.base} has gone on. First merge it into ${wt}`,
              `${ctx.base} が先に進んでいます。先に ${wt} へマージします`,
            ),
          ]
        : []),
      t(
        `work out the behavior in ${wt} (${branchOf(epic)}) and settle it with cupola settle (cupola-behavior)`,
        `${wt}（${branchOf(epic)}）でふるまいを詰め、cupola settle で固定します（cupola-behavior）`,
      ),
      ...(prototype
        ? [
            t(
              `The prototype that was touched and agreed on: ${prototype}`,
              `触って合意したプロトタイプ: ${prototype}`,
            ),
          ]
        : []),
    ].join("\n");
  }
  const behind = state.stage === "finish" && (await isBehind(ctx, f));
  if (behind && (state.finish === f.head || state.offered !== f.head))
    return t(
      `${ctx.base} has gone on. Merge it into ${wt} and offer that with cupola wait (cupola-build)`,
      `${ctx.base} が先に進んでいます。${wt} へマージし、cupola wait で出します（cupola-build）`,
    );
  if (state.stage === "finish" && state.finish === f.head)
    return t(
      `wait with cupola wait until a person runs cupola merge ${epic.id}`,
      `人が cupola merge ${epic.id} するのを、cupola wait で待ちます`,
    );
  if (state.offered === f.head)
    return `${t("wait for the agreement with cupola wait", "cupola wait で合意を待ちます")}${behind ? t(` (${ctx.base} has gone on and has to be merged in before the epic can be merged)`, `（${ctx.base} が先に進んだので、エピックをマージする前に、それをマージする必要があります）`) : ""}`;
  return state.stage === "use-case"
    ? t(
        `build the prototype in ${wt} and offer it with cupola wait (cupola-prototype)`,
        `${wt} でプロトタイプを作り、cupola wait で出します（cupola-prototype）`,
      )
    : t(
        `build the real thing from the tests in ${wt} and offer it with cupola wait (cupola-build)`,
        `${wt} でテストから本実装を作り、cupola wait で出します（cupola-build）`,
      );
}

import { branchOf, captureOf, prototypeOf } from "./core/epic.ts";
import { describeQuestion, describeWords, openQuestions, toDoAt } from "./core/flow.ts";
import {
  awaitsCapture,
  type Ctx,
  type Facts,
  foundWorktree,
  isBehind,
  workplaceOf,
} from "./epics.ts";

const NAMES = { "use-case": "ユースケース", behavior: "ふるまい", finish: "仕上がり" };
const DECIDED = { true: "はい", false: "いいえ" };

/**
 * Where an epic stands and what the AI does next, from the record alone: whoever picks it up, in
 * whatever session, reads the same. The worktree to go on in is made, unless this is only a look.
 */
export async function describeNow(ctx: Ctx, f: Facts, look = false): Promise<string> {
  const { state, epic } = f;
  if (f.merged) return `${epic.id} はマージされています`;
  if (!f.sealed) return `${epic.id} はまだエピックではありません（cupola epic で封じます）`;
  const lines = [`${epic.id}: ${NAMES[state.stage]}の段（版 ${f.head.slice(0, 7)}）`];
  const answered = state.questions.filter((q) => q.state === "answered");
  if (state.stage === "behavior" && answered.length > 0)
    lines.push(
      "",
      "答えのある問い:",
      ...answered.map((q) => {
        const said = q.agree === undefined ? "" : DECIDED[`${q.agree}`];
        return `${describeQuestion(q)}\n   → ${[said, q.answer].filter((x) => x).join("。")}`;
      }),
    );
  if (openQuestions(state).length > 0)
    lines.push("", "答えを待っている問い:", ...openQuestions(state).map(describeQuestion));
  const todo = toDoAt(state.stage, f.events);
  if (todo.length > 0) lines.push("", "この段で応えること:", ...todo.map((t) => `- ${t}`));
  if (state.unsorted.length > 0)
    lines.push("", `人の言葉（${state.unsorted.length} 件）:`, describeWords(state.unsorted));
  return [...lines, "", `次: ${await nextOf(ctx, f, look)}`].join("\n");
}

async function nextOf(ctx: Ctx, f: Facts, look: boolean): Promise<string> {
  const { state, epic } = f;
  const wt = look
    ? ((await foundWorktree(ctx, f.branch)) ?? `cupola status ${epic.id} が作るワークツリー`)
    : await workplaceOf(ctx, f);
  if (state.unsorted.length > 0)
    return `言葉を全部読み、cupola sort <none | use-case | behavior | finish> -n ${state.unsorted.length} -c "どうするか" で振り分けます（cupola-sort）`;
  if (state.stage === "behavior") {
    if (openQuestions(state).length > 0) return "cupola wait で答えを待ちます";
    if (await awaitsCapture(ctx, epic))
      return `今の動きの書き起こし（${captureOf(epic)}）を人が認め、${ctx.base} に入るのを待ちます。入ったら ${wt} に ${ctx.base} を取り込みます（cupola-behavior）`;
    const prototype = await foundWorktree(ctx, prototypeOf(epic));
    // Such as what was just written down of the product as it is: the behavior starts from there.
    const behind = await isBehind(ctx, f);
    return [
      ...(behind ? [`${ctx.base} が先に進んでいます。先に ${wt} に取り込みます`] : []),
      `${wt}（${branchOf(epic)}）でふるまいを詰め、cupola settle で固定します（cupola-behavior）`,
      ...(prototype ? [`触って合意したプロトタイプ: ${prototype}`] : []),
    ].join("\n");
  }
  const behind = state.stage === "finish" && (await isBehind(ctx, f));
  if (behind && (state.finish === f.head || state.offered !== f.head))
    return `${ctx.base} が先に進んでいます。${wt} に取り込み、cupola wait で出します（cupola-build）`;
  if (state.stage === "finish" && state.finish === f.head)
    return `人が cupola merge ${epic.id} するのを、cupola wait で待ちます`;
  if (state.offered === f.head)
    return `cupola wait で合意を待ちます${behind ? `（${ctx.base} が先に進んだので、マージの前に取り込みが要ります）` : ""}`;
  return state.stage === "use-case"
    ? `${wt} でプロトタイプを作り、cupola wait で出します（cupola-prototype）`
    : `${wt} でテストから本実装を作り、cupola wait で出します（cupola-build）`;
}

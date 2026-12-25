import { apply, type Event, inOrder, STAGES, START, type Stage } from "../core/flow.ts";
import { t } from "../say.ts";

interface AtStage {
  /** Versions people were given to touch. */
  offered: number;
  /** Times a person asked for changes. */
  changes: number;
  /** Times the work went back from here to an earlier stage. */
  back: number;
}
export interface Measures {
  stages: Record<Stage, AtStage>;
  questions: number;
  withdrawn: number;
  /** Times the AI itself opened settled behavior again. */
  reopened: number;
}

const rank = (s: Stage) => STAGES.indexOf(s);

/** How often an epic was done over, counted from its record: no words, no names. */
export function measure(events: Event[]): Measures {
  const none = (): AtStage => ({ offered: 0, changes: 0, back: 0 });
  const m: Measures = {
    stages: { "use-case": none(), behavior: none(), finish: none() },
    questions: 0,
    withdrawn: 0,
    reopened: 0,
  };
  let state = START;
  for (const e of inOrder(events)) {
    const at = m.stages[state.stage];
    if (e.kind === "offer") at.offered++;
    if (e.kind === "request-changes") at.changes++;
    // Recorded by mistake: nobody asked for it.
    if (e.kind === "unsay" && state.unsorted.at(-1)?.kind === "request-changes")
      m.stages[state.before?.stage ?? state.stage].changes--;
    if (e.kind === "ask") m.questions++;
    if (e.kind === "withdraw") m.withdrawn++;
    if (e.kind === "reopen") m.reopened++;
    const next = apply(state, e);
    if (rank(next.stage) < rank(state.stage)) at.back++;
    state = next;
  }
  return m;
}

export function measuresText(m: Measures): string {
  const names: Record<Stage, string> = {
    "use-case": t("Use cases", "ユースケース"),
    behavior: t("Behavior", "ふるまい"),
    finish: t("Finish", "仕上がり"),
  };
  return [
    t(
      "| Stage | Versions offered | Changes asked for | Went back to an earlier stage |",
      "| ステージ | 出したバージョン | 直しの依頼 | 前のステージに戻った回数 |",
    ),
    "|---|---|---|---|",
    ...STAGES.map((s) => {
      const { offered, changes, back } = m.stages[s];
      return `| ${names[s]} | ${offered} | ${changes} | ${back} |`;
    }),
    "",
    t(
      `Questions asked: ${m.questions} (withdrawn: ${m.withdrawn}). Settled behavior opened again by the AI: ${m.reopened}`,
      `AI からの問い: ${m.questions}（取り下げ: ${m.withdrawn}）。固定したふるまいを AI が開け直した回数: ${m.reopened}`,
    ),
  ].join("\n");
}

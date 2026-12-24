import { describeQuestion, type Event, openQuestions, type State } from "./flow.ts";

interface Standing {
  state: State;
  merged: boolean;
  head: string;
  /** The base has gone on without it. */
  behind: boolean;
}

/** What the epic's window says about where it stands, for anyone who only looks there. */
export function statusText({ state, merged, head, behind }: Standing, id: string): string {
  if (merged) return "**マージ済み**";
  const offered = state.offered === head;
  if (state.stage === "use-case") {
    if (!offered)
      return "**ユースケースのプロトタイプを作っています**\n\nいまは何もしなくて大丈夫です。";
    return [
      "**ユースケースの合意待ち（1/3）**",
      `\`cupola try ${id}\` で立てて触り、これが欲しいものかを見てください。見た目や細かい動きは、まだ粗いままです。`,
      "この PR のレビュー（Comment / Approve / Request changes）か、`cupola review` で返せます。触って確かめるための PR なので、マージはしません。",
    ].join("\n\n");
  }
  if (state.stage === "behavior") {
    const open = openQuestions(state);
    if (open.length === 0)
      return "**ふるまいを決めています（2/3）**\n\nいまは何もしなくて大丈夫です。";
    return `**答え待ち（2/3 ふるまい）**\n\n下の問いに、\`cupola answer <番号> "…" -e ${id}\` で答えてください。${
      open.some((q) => q.loosens)
        ? '「はい / いいえ」と付いた問いには、`"…"` の代わりに `--yes` か `--no` を付けます。'
        : ""
    }`;
  }
  if (state.finish === head && state.unsorted.length > 0)
    return "**届いた言葉を読んでいます**\n\nまだマージしないでください。";
  if (state.finish === head && behind)
    return "**ベースブランチの変更を取り込んでいます**\n\nまだマージしないでください。取り込んだ版を、もう一度触ってもらいます。";
  if (state.finish === head)
    return `**マージの合図待ち**\n\n仕上がりに合意しました。入れてよいときに \`cupola merge ${id}\` か、この PR のマージで入ります。`;
  if (!offered) return "**本実装を作っています**\n\nいまは何もしなくて大丈夫です。";
  return [
    "**仕上がりの合意待ち（3/3）**",
    `\`cupola try ${id}\` で本物を触ってください。テストは全部通っています。`,
    "この PR のレビューか、`cupola review` で返せます。",
  ].join("\n\n");
}

export const closedText = (id: string) =>
  `**ユースケースに合意しました**\n\nここからは \`epic/${id}\` で作ります。`;

/** What was done about people's words since the version offered before this one. */
export function handledSince(events: Event[]): string[] {
  const offers = events.flatMap((e, i) => (e.kind === "offer" ? [{ i, version: e.version }] : []));
  const last = offers.at(-1);
  const before = offers.findLast((o) => o.version !== last?.version);
  return events
    .slice(before ? before.i + 1 : 0)
    .flatMap((e) => (e.kind === "sort" ? [e.text] : []));
}

/** What the window shows under the brief: worked out from the record, so nobody writes it. */
export function extraOf(events: Event[], state: State): string {
  const handled = handledSince(events);
  const open = openQuestions(state);
  return [
    ...(open.length === 0
      ? []
      : [`## 答えてほしい問い\n\n${open.map(describeQuestion).join("\n\n")}`]),
    ...(handled.length === 0
      ? []
      : [`## 前の版への言葉をどうしたか\n\n${handled.map((t) => `- ${t}`).join("\n")}`]),
  ].join("\n\n");
}

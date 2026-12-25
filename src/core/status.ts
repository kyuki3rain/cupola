import { t } from "../say.ts";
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
  if (merged) return t("**Merged**", "**マージ済み**");
  const offered = state.offered === head;
  if (state.stage === "use-case") {
    if (!offered)
      return t(
        "**Building a prototype of the use cases**\n\nNothing is needed from you now.",
        "**ユースケースのプロトタイプを作っています**\n\nいまは何もしなくて大丈夫です。",
      );
    return [
      t("**Waiting for agreement to the use cases (1/3)**", "**ユースケースの合意待ち（1/3）**"),
      t(
        `Touch it (\`.cupola/run.md\` on this branch says how, or ask the AI) and see whether this is what you want. Its looks and details are still rough.`,
        `触って、これが欲しいものかを見てください（触り方は、このブランチの \`.cupola/run.md\` にあります。AI に頼んでもかまいません）。見た目や細かい動きは、まだラフなままです。`,
      ),
      t(
        "Reply with a review of this pull request (Comment / Approve / Request changes) or with `cupola review`. This pull request is only for touching: do not merge it.",
        "この PR のレビュー（Comment / Approve / Request changes）か、`cupola review` で返せます。触って確かめるための PR なので、マージはしません。",
      ),
    ].join("\n\n");
  }
  if (state.stage === "behavior") {
    const open = openQuestions(state);
    if (open.length === 0)
      return t(
        "**Working out the behavior (2/3)**\n\nNothing is needed from you now.",
        "**ふるまいを決めています（2/3）**\n\nいまは何もしなくて大丈夫です。",
      );
    const how = t(
      `**Waiting for answers (2/3, behavior)**\n\nAnswer the questions below with \`cupola answer <number> "…" -e ${id}\`.`,
      `**答え待ち（2/3 ふるまい）**\n\n下の問いに、\`cupola answer <番号> "…" -e ${id}\` で答えてください。`,
    );
    if (!open.some((q) => q.loosens)) return how;
    return `${how}${t(
      ' For one marked "yes / no", give `--yes` or `--no` in place of `"…"`.',
      '「はい / いいえ」と付いた問いには、`"…"` の代わりに `--yes` か `--no` を付けます。',
    )}`;
  }
  if (state.finish === head && state.unsorted.length > 0)
    return t(
      "**Reading what you said**\n\nPlease do not merge yet.",
      "**届いた言葉を読んでいます**\n\nまだマージしないでください。",
    );
  if (state.finish === head && behind)
    return t(
      "**Merging in what changed on the base branch**\n\nPlease do not merge yet. You will be asked to touch the version with it.",
      "**ベースブランチの変更をマージしています**\n\nこの PR はまだマージしないでください。変更の入ったバージョンを、もう一度触ってもらいます。",
    );
  if (state.finish === head)
    return t(
      `**Waiting for the word to merge**\n\nThe finish is agreed on. When it may go in, run \`cupola merge ${id}\` or merge this pull request.`,
      `**マージの合図待ち**\n\n仕上がりに合意しました。マージしてよいときに \`cupola merge ${id}\` を打つか、この PR をマージしてください。`,
    );
  if (!offered)
    return t(
      "**Building the real thing**\n\nNothing is needed from you now.",
      "**本実装を作っています**\n\nいまは何もしなくて大丈夫です。",
    );
  return [
    t("**Waiting for agreement to the finish (3/3)**", "**仕上がりの合意待ち（3/3）**"),
    t(
      `Touch the real thing (\`.cupola/run.md\` on this branch says how, or ask the AI). All its tests pass.`,
      `本物を触ってください（触り方は、このブランチの \`.cupola/run.md\` にあります。AI に頼んでもかまいません）。テストは全部通っています。`,
    ),
    t(
      "Reply with a review of this pull request or with `cupola review`.",
      "この PR のレビューか、`cupola review` で返せます。",
    ),
  ].join("\n\n");
}

export const closedText = (id: string) =>
  t(
    `**The use cases are agreed on**\n\nFrom here it is built on \`epic/${id}\`.`,
    `**ユースケースに合意しました**\n\nここからは \`epic/${id}\` で作ります。`,
  );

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
      : [
          `## ${t("Questions to answer", "答えてほしい問い")}\n\n${open.map(describeQuestion).join("\n\n")}`,
        ]),
    ...(handled.length === 0
      ? []
      : [
          `## ${t("What was done about your words on the version before", "前のバージョンへの言葉をどうしたか")}\n\n${handled.map((t) => `- ${t}`).join("\n")}`,
        ]),
  ].join("\n\n");
}

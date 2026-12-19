import type { Stage } from "./review.ts";

/** What the epic's window says about where it stands, for anyone who only looks there. */
export function statusText(
  stage: Stage,
  waiting: "review" | "merge" | undefined,
  id: string,
): string {
  if (stage === "merged") return "**マージ済み**";
  if (waiting === "review") {
    return [
      "**レビュー待ち**",
      `\`cupola try ${id}\` で立てて触り、ブリーフ（この PR の本文）を読んでください。`,
      "この PR のレビュー（Comment / Approve / Request changes）か、`cupola review` で返せます。",
    ].join("\n\n");
  }
  if (waiting === "merge") {
    return [
      "**マージの合図待ち**",
      `リファクターが済み、テストは全部 green です。入れてよいときに \`cupola merge ${id}\` かこの PR のマージで入ります。`,
    ].join("\n\n");
  }
  if (stage === "fixing")
    return "**直しています**\n\nrequest changes を受けて、レビューコメントを振り分けて直しています。";
  if (stage === "refactor")
    return "**リファクター中**\n\napprove を受けて、テストを守りながら作り直しています。";
  return "**プロトタイプを作っています**\n\nいまは何もしなくて大丈夫です。";
}

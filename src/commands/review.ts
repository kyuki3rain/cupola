import { randomBytes } from "node:crypto";
import type { ReviewKind } from "../core/review.ts";
import { type Ctx, type Facts, record, resolveEpic, scenariosAt, syncedFacts } from "../epics.ts";
import { userName } from "../git.ts";

export interface ReviewArgs {
  epic: string | undefined;
  comment: string | undefined;
  scenario: number | undefined;
  /** The version the person touched, as `cupola try` told it. */
  approve: string | undefined;
  requestChanges: boolean;
}

/**
 * Records a review word for word on the branch the epic's work is on: a comment, or the approve /
 * request changes that closes the review of its current commit. The same in either mode; nothing
 * is written on the pull request. An approve names the version that was touched, and holds only while
 * that is still the newest.
 */
export async function reviewCommand(ctx: Ctx, a: ReviewArgs): Promise<void> {
  if (a.approve !== undefined && a.requestChanges)
    throw new Error("--approve と --request-changes はどちらか一つです");
  const kind: ReviewKind =
    a.approve !== undefined ? "approve" : a.requestChanges ? "request-changes" : "comment";
  if (kind === "comment" && (a.comment ?? "").trim() === "") {
    throw new Error('cupola review --comment "…" か --approve <版> / --request-changes');
  }
  const f = await syncedFacts(ctx, await resolveEpic(ctx, a.epic));
  if (f.stage === "creating") throw new Error(`${f.epic.id} はまだエピックになっていません`);
  if (f.stage === "merged") throw new Error(`${f.epic.id} はもうマージされています`);
  if (
    a.scenario !== undefined &&
    !(await scenariosAt(ctx, f)).some((s) => s.number === a.scenario)
  ) {
    throw new Error(`シナリオ ${a.scenario} はありません`);
  }
  if (a.approve !== undefined) mustBeNewest(f, a.approve);
  await record(ctx, f, [
    {
      kind,
      text: a.comment ?? "",
      ...(a.scenario === undefined ? {} : { scenario: a.scenario }),
      commit: f.head,
      by: await userName(ctx.root),
      at: new Date().toISOString(),
      via: "cli",
      ref: `cli-${randomBytes(4).toString("hex")}`,
    },
  ]);
  const said = {
    comment: "レビューコメントを記録しました",
    approve: "approve しました",
    "request-changes": "request changes しました",
  };
  console.log(`${f.epic.id}: ${said[kind]}`);
}

/** What was touched is agreed on, not what the AI has committed since. */
function mustBeNewest(f: Facts, touched: string): void {
  if (!/^[0-9a-f]{7,40}$/.test(touched))
    throw new Error(`版は cupola try が出す 7 桁以上の英数字です: ${touched}`);
  if (!f.head.startsWith(touched))
    throw new Error(
      `${touched} は今の版ではありません（今は ${f.head.slice(0, 7)}）。cupola try ${f.epic.id} で今の版を触ってから approve してください`,
    );
}

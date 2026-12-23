import { randomBytes } from "node:crypto";
import type { ReviewKind } from "../core/review.ts";
import { type Ctx, record, resolveEpic, scenariosAt, syncedFacts } from "../epics.ts";
import { userName } from "../git.ts";

export interface ReviewArgs {
  epic: string | undefined;
  comment: string | undefined;
  scenario: number | undefined;
  approve: boolean;
  requestChanges: boolean;
}

/**
 * Records a review word for word on the branch the epic's work is on: a comment, or the approve /
 * request changes that closes the review of its current commit. The same in either mode; nothing
 * is written on the pull request.
 */
export async function reviewCommand(ctx: Ctx, a: ReviewArgs): Promise<void> {
  if (a.approve && a.requestChanges)
    throw new Error("--approve と --request-changes はどちらか一つです");
  const kind: ReviewKind = a.approve ? "approve" : a.requestChanges ? "request-changes" : "comment";
  if (kind === "comment" && (a.comment ?? "").trim() === "") {
    throw new Error('cupola review --comment "…" か --approve / --request-changes');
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

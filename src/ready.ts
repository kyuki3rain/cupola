import { testCheckout } from "./commands/test.ts";
import { AFTER_AGREEMENT, missingBriefHeadings } from "./core/epic.ts";
import {
  briefAt,
  type Ctx,
  documentChanges,
  type Facts,
  unexplained,
  workAt,
  workplaceOf,
} from "./epics.ts";
import { git, isClean } from "./git.ts";
import { describeResult, green } from "./runner/run.ts";

/**
 * What every hand-over goes by, to people, to the agreement and to the base: the very commit the
 * facts are of is green, and its brief accounts for every changed document.
 */
export async function mustBeReady(ctx: Ctx, f: Facts): Promise<void> {
  const wt = await workplaceOf(ctx, f);
  if (!(await isClean(wt)))
    throw new Error(`${wt} に未コミットの変更があります。コミットしてからやり直してください`);
  if ((await workAt(ctx.root, f.epic, await git(wt, ["rev-parse", "HEAD"]))) !== f.head)
    throw new Error(`${wt} が ${f.branch} の先頭と違います。取り込んでからやり直してください`);
  const result = await testCheckout(ctx, wt);
  if (!green(result)) {
    console.log(describeResult(result));
    throw new Error("通らない例があるので、まだ先へ進めません");
  }
  const brief = (await briefAt(ctx, f)) ?? "";
  const missing = missingBriefHeadings(brief);
  if (missing.length > 0)
    throw new Error(`ブリーフに「${missing.join("」「")}」の見出しがありません`);
  const silent = unexplained(f, brief, await documentChanges(ctx, f));
  if (silent.length > 0) {
    const where = f.agreed ? `「${AFTER_AGREEMENT}」に` : "に";
    throw new Error(
      `文書の変更の理由がブリーフ${where}ありません（振る舞いの名前を添えて書いてください）:\n${silent
        .map((c) => `  ${c.id}: ${c.text}`)
        .join("\n")}`,
    );
  }
}

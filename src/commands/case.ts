import type { Ctx } from "../epics.ts";
import { t } from "../say.ts";

/** Puts a case down as given; it is not rewritten afterwards. */
export async function caseCommand(ctx: Ctx, text: string): Promise<void> {
  if (text.trim() === "") throw new Error(t("The case has no words", "ケースの言葉が空です"));
  const n = await ctx.host.addCase(text);
  console.log(t(`Case ${n}`, `ケース ${n}`));
}

import type { Ctx } from "../epics.ts";

/** Puts a case down as given; it is not rewritten afterwards. */
export async function caseCommand(ctx: Ctx, text: string): Promise<void> {
  if (text.trim() === "") throw new Error("ケースの言葉が空です");
  const n = await ctx.host.addCase(text);
  console.log(`ケース ${n}`);
}

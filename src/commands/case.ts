import type { Ctx } from "../epics.ts";

/** Puts a person's words down as a case, exactly as given. */
export async function caseCommand(ctx: Ctx, text: string): Promise<void> {
  if (text.trim() === "") throw new Error("ケースの言葉が空です");
  const n = await ctx.host.addCase(text);
  console.log(`ケース ${n}`);
}

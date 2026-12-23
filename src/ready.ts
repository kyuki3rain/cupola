import { existsSync } from "node:fs";
import { join } from "node:path";
import { testCheckout } from "./commands/test.ts";
import { DECIDED, hasDecided } from "./core/epic.ts";
import { briefAt, type Ctx, configAt, type Facts, isBehind, workAt, workplaceOf } from "./epics.ts";
import { run } from "./exec.ts";
import { git, isClean, mergeBase, tip } from "./git.ts";
import { describeResult, green, lastLines } from "./runner/run.ts";

export const AEL = ".ael";
const PINS = `${AEL}/ael.pins`;

/** The worktree of the epic's work, holding exactly the version the facts are of. */
export async function checkedOut(ctx: Ctx, f: Facts): Promise<string> {
  const wt = await workplaceOf(ctx, f);
  if (!(await isClean(wt)))
    throw new Error(`${wt} に未コミットの変更があります。コミットしてからやり直してください`);
  if ((await workAt(ctx.root, f.epic, await git(wt, ["rev-parse", "HEAD"]))) !== f.head)
    throw new Error(`${wt} が ${f.branch} の先頭と違います。取り込んでからやり直してください`);
  return wt;
}

/** Checks the behavior itself, by Quintael unless the configuration names something else. */
export async function mustHold(ctx: Ctx, wt: string): Promise<void> {
  const command =
    (await configAt(ctx, wt)).check ??
    (existsSync(join(wt, AEL)) ? "npx --no-install quintael check" : undefined);
  if (!command) return;
  const r = await run("sh", ["-c", command], { cwd: wt, group: true });
  if (r.code === 0) return;
  console.log(lastLines(`${r.stdout}${r.stderr}`, 40));
  throw new Error(`ふるまいの確かめ（${command}）が通りません`);
}

/** What was pinned at a version, or nothing when its product has no behavior written down. */
export async function pinsAt(ctx: Ctx, version: string): Promise<string> {
  const r = await run("git", ["rev-parse", "--verify", "--quiet", `${version}:${PINS}`], {
    cwd: ctx.root,
  });
  return r.code === 0 ? r.stdout.trim() : "";
}

/** The requirement files in which something fixed before was rewritten or taken away. */
export async function rewritten(ctx: Ctx, f: Facts): Promise<string[]> {
  const settled = f.events.findLast((e) => e.kind === "settle");
  const baseTip = await tip(ctx.root, ctx.base);
  const before =
    settled?.kind === "settle"
      ? settled.version
      : baseTip && (await mergeBase(ctx.root, f.head, baseTip));
  if (!before) return [];
  const range = ["diff", "--numstat", "--no-renames", before, f.head, "--", AEL];
  return (await git(ctx.root, range)).split("\n").flatMap((line) => {
    const [, gone, file] = line.split("\t");
    return file?.endsWith(".k") && gone !== "0" ? [file] : [];
  });
}

/**
 * What a version goes by before people are given it to touch, and before it is merged: the very
 * commit the facts are of passes, and what was fixed is still what it was.
 */
export async function mustBeReady(ctx: Ctx, f: Facts): Promise<void> {
  const wt = await checkedOut(ctx, f);
  if (!hasDecided((await briefAt(ctx, f)) ?? ""))
    throw new Error(`ブリーフに「${DECIDED}」の見出しがありません`);
  if (f.state.stage === "finish") {
    if (await isBehind(ctx, f))
      throw new Error(`${ctx.base} が先に進んでいます。${wt} に取り込んでからやり直してください`);
    if ((await pinsAt(ctx, f.head)) !== f.state.settled?.pins)
      throw new Error(
        "固定したふるまいが変わっています。cupola reopen でふるまいの段に戻り、固定し直してください",
      );
    await mustHold(ctx, wt);
  }
  const result = await testCheckout(ctx, wt);
  if (!green(result)) {
    console.log(describeResult(result));
    throw new Error("通らないものがあるので、まだ先へ進めません");
  }
}

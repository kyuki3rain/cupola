import { existsSync } from "node:fs";
import { join } from "node:path";
import { testCheckout } from "./commands/test.ts";
import { DECIDED, hasDecided } from "./core/epic.ts";
import {
  baseTipOf,
  briefAt,
  type Ctx,
  configAt,
  type Facts,
  isBehind,
  workAt,
  workplaceOf,
} from "./epics.ts";
import { run } from "./exec.ts";
import { git, isClean, mergeBase } from "./git.ts";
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

/**
 * Makes the test cases anew, by Quintael unless the configuration names something else: checking
 * the behavior says nothing of those left from before a change. Any difference stays to be committed.
 */
export async function mustBeFresh(ctx: Ctx, wt: string): Promise<void> {
  const command =
    (await configAt(ctx, wt)).generate ??
    (existsSync(join(wt, ".quintael")) ? "npx --no-install quintael generate" : undefined);
  if (!command) return;
  const r = await run("sh", ["-c", command], { cwd: wt, group: true });
  if (r.code !== 0) {
    console.log(lastLines(`${r.stdout}${r.stderr}`, 40));
    throw new Error(`テストケース作り（${command}）が通りません`);
  }
  if (!(await isClean(wt)))
    throw new Error(
      "テストケースが古いままでした。作り直したので、git diff で見てコミットし、もう一度 cupola settle を打ってください",
    );
}

/** What was pinned at a version, or nothing when its product has no behavior written down. */
export async function pinsAt(ctx: Ctx, version: string): Promise<string> {
  const r = await run("git", ["rev-parse", "--verify", "--quiet", `${version}:${PINS}`], {
    cwd: ctx.root,
  });
  return r.code === 0 ? r.stdout.trim() : "";
}

/** How many lines of each requirement file at `from` are no longer there at `to`. */
async function goneFrom(ctx: Ctx, from: string, to: string): Promise<Map<string, number>> {
  // -z: without it a name that is not ASCII comes quoted.
  const range = ["diff", "--numstat", "-z", "--no-renames", from, to, "--", AEL];
  const gone = new Map<string, number>();
  for (const line of (await git(ctx.root, range)).split("\0")) {
    const [, count, file] = line.split("\t");
    if (file?.endsWith(".k") && count !== "0") gone.set(file, Number(count));
  }
  return gone;
}

const settledAt = (f: Facts) => {
  const e = f.events.findLast((x) => x.kind === "settle");
  return e?.kind === "settle" ? e.version : undefined;
};

/**
 * The requirement files in which something the base has is missing, beyond what was already
 * missing when the behavior was last fixed: such as another epic's, dropped while taking it in.
 */
async function lostFromBase(ctx: Ctx, f: Facts): Promise<string[]> {
  const baseTip = await baseTipOf(ctx);
  const base = baseTip && (await mergeBase(ctx.root, f.head, baseTip));
  if (!base) return [];
  const settled = settledAt(f);
  const then = settled && (await mergeBase(ctx.root, settled, baseTip));
  const known = settled && then ? await goneFrom(ctx, then, settled) : new Map<string, number>();
  const now = await goneFrom(ctx, base, f.head);
  return [...now].flatMap(([file, n]) => (n > (known.get(file) ?? 0) ? [file] : []));
}

/** The requirement files in which something fixed before was rewritten or taken away. */
export async function rewritten(ctx: Ctx, f: Facts): Promise<string[]> {
  const settled = settledAt(f);
  const own = settled ? [...(await goneFrom(ctx, settled, f.head)).keys()] : [];
  return [...new Set([...own, ...(await lostFromBase(ctx, f))])].sort();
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
    const lost = await lostFromBase(ctx, f);
    if (lost.length > 0)
      throw new Error(
        `${ctx.base} にある約束が消えています: ${lost.join(", ")}\n取り込みで落としたなら戻し、cupola reopen で固定し直してください`,
      );
    await mustHold(ctx, wt);
  }
  const result = await testCheckout(ctx, wt);
  if (!green(result)) {
    console.log(describeResult(result));
    throw new Error("通らないものがあるので、まだ先へ進めません");
  }
}

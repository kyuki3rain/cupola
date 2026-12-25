import { existsSync } from "node:fs";
import { join } from "node:path";
import { CONFIG } from "./config.ts";
import { linksIn, missing, promisesIn } from "./core/behavior.ts";
import {
  baseTipOf,
  type Ctx,
  configAt,
  type Facts,
  isBehind,
  readAt,
  workAt,
  workplaceOf,
} from "./epics.ts";
import { run } from "./exec.ts";
import { git, isClean, mergeBase } from "./git.ts";
import { t } from "./say.ts";

export const AEL = ".ael";
const PINS = `${AEL}/ael.pins`;
const MODELS = ".quintael/models";

/** The end of a long output, where test runners put what failed. */
const lastLines = (text: string, n: number) => text.trimEnd().split("\n").slice(-n).join("\n");

/** The worktree of the epic's work, holding exactly the version the facts are of. */
export async function checkedOut(ctx: Ctx, f: Facts): Promise<string> {
  const wt = await workplaceOf(ctx, f);
  if (!(await isClean(wt)))
    throw new Error(
      t(
        `${wt} has uncommitted changes. Commit them, then try again`,
        `${wt} に未コミットの変更があります。コミットしてからやり直してください`,
      ),
    );
  if ((await workAt(ctx.root, f.epic, await git(wt, ["rev-parse", "HEAD"]))) !== f.head)
    throw new Error(
      t(
        `${wt} is not at the tip of ${f.branch}. Merge that in, then try again`,
        `${wt} が ${f.branch} の先頭と違います。それをマージしてからやり直してください`,
      ),
    );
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
  throw new Error(
    t(
      `The check of the behavior (${command}) does not pass`,
      `ふるまいの確かめ（${command}）が通りません`,
    ),
  );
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
    throw new Error(
      t(`Making the test cases (${command}) fails`, `テストケース作り（${command}）が通りません`),
    );
  }
  if (!(await isClean(wt)))
    throw new Error(
      t(
        "The test cases were out of date and have been made anew. Look at them with git diff, commit, and run cupola settle again",
        "テストケースが古いままでした。作り直したので、git diff で見てコミットし、もう一度 cupola settle を打ってください",
      ),
    );
}

/** What each requirement file says at a version. */
async function promisesAt(ctx: Ctx, version: string): Promise<Map<string, string[]>> {
  const names = await git(ctx.root, ["ls-tree", "-r", "-z", "--name-only", version, "--", AEL]);
  const files = names.split("\0").filter((file) => file.endsWith(".k"));
  return new Map(
    await Promise.all(
      files.map(
        async (file) => [file, promisesIn((await readAt(ctx, version, file)) ?? "")] as const,
      ),
    ),
  );
}

/** Whether the product has any behavior written down at a version. */
export const hasBehavior = async (ctx: Ctx, version: string) =>
  (await promisesAt(ctx, version)).size > 0;

/** How much of what each requirement file says at `from` is no longer there at `to`. */
async function goneFrom(ctx: Ctx, from: string, to: string): Promise<Map<string, number>> {
  const [before, after] = await Promise.all([promisesAt(ctx, from), promisesAt(ctx, to)]);
  return new Map(
    [...before].flatMap(([file, lines]) => {
      const n = missing(lines, after.get(file) ?? []).length;
      return n > 0 ? [[file, n] as const] : [];
    }),
  );
}

/**
 * What is not as it was settled: what the behavior says, a model, or a link that was there. A new
 * link, such as to a test written since, is not a change.
 */
async function changedSince(ctx: Ctx, from: string, to: string): Promise<string[]> {
  const [before, after] = await Promise.all([promisesAt(ctx, from), promisesAt(ctx, to)]);
  const files = [...new Set([...before.keys(), ...after.keys()])];
  const said = files.filter(
    (file) => (before.get(file) ?? []).join("\n") !== (after.get(file) ?? []).join("\n"),
  );
  const range = ["diff", "--name-only", "-z", "--no-renames", "--diff-filter=MD", from, to];
  const models = await git(ctx.root, [...range, "--", MODELS]);
  const links = async (at: string) => linksIn((await readAt(ctx, at, PINS)) ?? "");
  return [
    ...said,
    ...models.split("\0").filter((file) => file !== ""),
    ...missing(await links(from), await links(to)),
  ];
}

/** The version settled last, also while the behavior is open again. */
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

/** Runs the product's own tests; only their exit code counts. */
async function mustPass(ctx: Ctx, wt: string): Promise<void> {
  const { test } = await configAt(ctx, wt);
  if (!test)
    throw new Error(
      t(
        `Write test in ${CONFIG}: the command that runs all of the product's tests`,
        `${CONFIG} に test を書いてください。製品のテストを全部流すコマンドです`,
      ),
    );
  // It may take minutes, or hang: whoever waits can tell which part is running.
  console.error(`${t("Running the product's tests", "製品のテストを流しています")}: ${test}`);
  const r = await run("sh", ["-c", test], { cwd: wt, group: true });
  if (r.code === 0) return;
  console.log(lastLines(`${r.stdout}${r.stderr}`, 40));
  throw new Error(
    t(`The product's tests (${test}) do not pass`, `製品のテスト（${test}）が通りません`),
  );
}

/**
 * What a version goes by before people are given it to touch, and before it is merged: it is the very
 * commit the facts are of, and at the finish the behavior is as it was settled and every test passes.
 * A prototype only has to be good to touch, which the AI sees to.
 */
export async function mustBeReady(ctx: Ctx, f: Facts): Promise<void> {
  const wt = await checkedOut(ctx, f);
  if (f.state.stage !== "finish") return;
  if (await isBehind(ctx, f))
    throw new Error(
      t(
        `${ctx.base} has gone on. Merge it into ${wt}, then try again`,
        `${ctx.base} が先に進んでいます。${wt} へマージしてからやり直してください`,
      ),
    );
  const lost = await lostFromBase(ctx, f);
  if (lost.length > 0)
    throw new Error(
      t(
        `Behavior that is in ${ctx.base} is gone: ${lost.join(", ")}\nIf a merge dropped it, put it back; then settle again after cupola reopen`,
        `${ctx.base} にあるふるまいが消えています: ${lost.join(", ")}\nマージで落としたなら戻し、cupola reopen で固定し直してください`,
      ),
    );
  const changed = await changedSince(ctx, f.state.settled ?? f.head, f.head);
  if (changed.length > 0)
    throw new Error(
      t(
        `The settled behavior has changed: ${changed.join(", ")}\nOnly links to tests may be added. Go back to the behavior stage with cupola reopen and settle it again`,
        `固定したふるまいが変わっています: ${changed.join(", ")}\n足せるのは、テストへの紐づけだけです。cupola reopen でふるまいのステージに戻り、固定し直してください`,
      ),
    );
  await mustHold(ctx, wt);
  await mustPass(ctx, wt);
}

import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BEHAVIORS } from "../core/behavior.ts";
import {
  branchOf,
  briefFile,
  epicFile,
  epicOf,
  folderOf,
  prototypeOf,
  renderEpic,
  scenariosFile,
} from "../core/epic.ts";
import { parseScenarios } from "../core/scenario.ts";
import { type Ctx, factsOf, resolveEpic, worktreeOf } from "../epics.ts";
import { claimBranches, currentBranch, fetch, git, hasOrigin, tip } from "../git.ts";
import { loadBehaviors } from "../runner/run.ts";

/**
 * `cupola epic <case> <name>` makes the epic's two branches, whose push decides which session gets
 * it, and the prototype's worktree. `cupola epic` in that worktree then seals the epic: the behavior
 * diff, epic.md and scenarios.md in its first commit. The epic's own branch stays empty until the
 * documents are agreed on.
 */
export async function epicCommand(ctx: Ctx, args: string[]): Promise<number> {
  if (args.length === 0) return seal(ctx);
  const [caseArg, short] = args;
  if (!caseArg || !/^\d+$/.test(caseArg) || !short)
    throw new Error("cupola epic <ケース番号> <短い名前>");
  const epic = epicOf(Number(caseArg), short);
  await ctx.host.readCase(epic.case); // the case must exist
  await fetch(ctx.root);
  const start = await tip(ctx.root, ctx.base);
  if (!start) throw new Error(`ベースブランチ ${ctx.base} がありません`);
  if (!(await claimBranches(ctx.root, [branchOf(epic), prototypeOf(epic)], start))) {
    console.log(`${epic.id} のブランチはもうあります（ほかのセッションが先に作りました）`);
    return 3;
  }
  const path = await worktreeOf(ctx, epic, prototypeOf(epic));
  console.log(
    [
      `${prototypeOf(epic)} を作りました（合意した文書の行き先は ${branchOf(epic)}）`,
      `ワークツリー: ${path}`,
      `そこで振る舞いの差分（${BEHAVIORS}/<入口>/<名前>.yaml）・${scenariosFile(epic)}・${briefFile(epic)} を書き、`,
      "そのワークツリーで cupola epic を打つとエピックになります。",
    ].join("\n"),
  );
  return 0;
}

async function seal(ctx: Ctx): Promise<number> {
  const epic = await resolveEpic(ctx, undefined);
  const facts = await factsOf(ctx, epic);
  if (facts.sealed)
    throw new Error(`${epic.id} はもうエピックです。文書の直しは、ふつうにコミットしてください`);
  if ((await currentBranch(ctx.here)) !== facts.branch)
    throw new Error(`${facts.branch} のワークツリーで打ってください`);
  const wt = ctx.here;
  await git(wt, ["add", "--all", "--", BEHAVIORS]);
  if ((await git(wt, ["diff", "--cached", "--name-only", "--", BEHAVIORS])) === "")
    throw new Error("振る舞いの差分がありません。エピックは振る舞いの差分から始まります");
  const behaviors = await loadBehaviors(wt);
  const source = await readFile(join(wt, scenariosFile(epic)), "utf8").catch(() => "");
  const scenarios = parseScenarios(source);
  if (scenarios.length === 0) throw new Error(`${scenariosFile(epic)} にシナリオがありません`);
  const examples = new Set(behaviors.flatMap((b) => b.examples.map((e) => `${b.id}: ${e.name}`)));
  for (const s of scenarios) {
    if (s.steps.length === 0) throw new Error(`シナリオ ${s.number} に手順がありません`);
    for (const step of s.steps) {
      if (!examples.has(`${step.behavior}: ${step.example}`)) {
        throw new Error(
          `シナリオ ${s.number} の ${step.behavior}: ${step.example} という例がありません`,
        );
      }
    }
  }
  const text = await ctx.host.readCase(epic.case);
  await writeFile(join(wt, epicFile(epic)), renderEpic(epic, text));
  await git(wt, ["add", "--all", "--", BEHAVIORS, folderOf(epic)]);
  await git(wt, ["commit", "--quiet", "-m", `epic: ${epic.id}`, "--", BEHAVIORS, folderOf(epic)]);
  if (await hasOrigin(wt)) {
    await git(wt, [
      "push",
      "--quiet",
      `--force-with-lease=refs/heads/${facts.branch}:${facts.tip}`,
      "origin",
      `HEAD:refs/heads/${facts.branch}`,
    ]);
  }
  console.log(
    [
      `エピック ${epic.id} を作りました`,
      "このワークツリーで、続けてプロトタイプを作ります。",
      "文書への意見は、プロトタイプをレビューに出すまでは、このセッションで伝えてください。",
    ].join("\n"),
  );
  return 0;
}

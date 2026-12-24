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
import { baseTipOf, type Ctx, factsOf, resolveEpic, worktreeOf } from "../epics.ts";
import { claimBranches, currentBranch, fetch, git, isAncestor, publish, sha } from "../git.ts";
import { loadBehaviors } from "../runner/run.ts";
import { t } from "../say.ts";

/**
 * `cupola epic <case> <name>` makes the epic's two branches, whose push decides which session gets
 * it, and the prototype's worktree. `cupola epic` in that worktree then seals the epic:
 * epic.md, scenarios.md and the examples its steps are made of in its first commit. The epic's own
 * branch stays empty until the use cases are agreed on.
 */
export async function epicCommand(ctx: Ctx, args: string[]): Promise<number> {
  if (args.length === 0) return seal(ctx);
  const [caseArg, short] = args;
  if (!caseArg || !/^\d+$/.test(caseArg) || !short)
    throw new Error(
      t("cupola epic <case number> <short name>", "cupola epic <ケース番号> <短い名前>"),
    );
  const epic = epicOf(Number(caseArg), short);
  await ctx.host.readCase(epic.case); // the case must exist
  await fetch(ctx.root);
  const start = await baseTipOf(ctx);
  if (!start)
    throw new Error(
      t(`There is no base branch ${ctx.base}`, `ベースブランチ ${ctx.base} がありません`),
    );
  const local = await sha(ctx.root, `refs/heads/${ctx.base}`);
  if (local && !(await isAncestor(ctx.root, local, start)))
    throw new Error(
      t(
        `${ctx.base} has commits that are not pushed yet. Push them, then start`,
        `${ctx.base} に、まだ push していないコミットがあります。push してから始めてください`,
      ),
    );
  if (!(await claimBranches(ctx.root, [branchOf(epic), prototypeOf(epic)], start))) {
    console.log(
      t(
        `The branches of ${epic.id} are there already (another session made them first)`,
        `${epic.id} のブランチはもうあります（ほかのセッションが先に作りました）`,
      ),
    );
    return 3;
  }
  const path = await worktreeOf(ctx, epic, prototypeOf(epic));
  console.log(
    [
      t(
        `Made ${prototypeOf(epic)} (after the use cases are agreed on, ${branchOf(epic)})`,
        `${prototypeOf(epic)} を作りました（ユースケースに合意したあとは ${branchOf(epic)}）`,
      ),
      t(`Worktree: ${path}`, `ワークツリー: ${path}`),
      t(
        `There, write ${scenariosFile(epic)}, the examples its steps are made of (${BEHAVIORS}/<entrance>/<name>.yaml) and ${briefFile(epic)};`,
        `そこで ${scenariosFile(epic)}・その手順の例（${BEHAVIORS}/<入口>/<名前>.yaml）・${briefFile(epic)} を書き、`,
      ),
      t(
        "then cupola epic in that worktree makes it an epic.",
        "そのワークツリーで cupola epic を打つとエピックになります。",
      ),
    ].join("\n"),
  );
  return 0;
}

async function seal(ctx: Ctx): Promise<number> {
  const epic = await resolveEpic(ctx, undefined);
  const facts = await factsOf(ctx, epic);
  if (facts.sealed)
    throw new Error(
      t(
        `${epic.id} is an epic already. Commit changes to its documents as usual`,
        `${epic.id} はもうエピックです。文書の直しは、ふつうにコミットしてください`,
      ),
    );
  if ((await currentBranch(ctx.here)) !== facts.branch)
    throw new Error(
      t(
        `Run this in the worktree of ${facts.branch}`,
        `${facts.branch} のワークツリーで打ってください`,
      ),
    );
  const wt = ctx.here;
  const behaviors = await loadBehaviors(wt);
  const source = await readFile(join(wt, scenariosFile(epic)), "utf8").catch(() => "");
  const scenarios = parseScenarios(source);
  if (scenarios.length === 0)
    throw new Error(
      t(`${scenariosFile(epic)} has no scenarios`, `${scenariosFile(epic)} にシナリオがありません`),
    );
  const examples = new Set(behaviors.flatMap((b) => b.examples.map((e) => `${b.id}: ${e.name}`)));
  for (const s of scenarios) {
    if (s.steps.length === 0)
      throw new Error(
        t(`Scenario ${s.number} has no steps`, `シナリオ ${s.number} に手順がありません`),
      );
    for (const step of s.steps) {
      if (!examples.has(`${step.behavior}: ${step.example}`)) {
        throw new Error(
          t(
            `Scenario ${s.number}: there is no example ${step.behavior}: ${step.example}`,
            `シナリオ ${s.number} の ${step.behavior}: ${step.example} という例がありません`,
          ),
        );
      }
    }
  }
  const text = await ctx.host.readCase(epic.case);
  await writeFile(join(wt, epicFile(epic)), renderEpic(epic, text));
  await git(wt, ["add", "--all", "--", BEHAVIORS, folderOf(epic)]);
  await git(wt, ["commit", "--quiet", "-m", `epic: ${epic.id}`, "--", BEHAVIORS, folderOf(epic)]);
  await publish(wt);
  console.log(
    [
      t(`Made epic ${epic.id}`, `エピック ${epic.id} を作りました`),
      t(
        "Go on in this worktree and build the prototype.",
        "このワークツリーで、続けてプロトタイプを作ります。",
      ),
      t(
        "Until the prototype is offered, say what you think in this session.",
        "プロトタイプを出すまでの意見は、このセッションで伝えてください。",
      ),
    ].join("\n"),
  );
  return 0;
}

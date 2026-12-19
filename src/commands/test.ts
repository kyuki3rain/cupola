import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseEpicId, scenariosFile } from "../core/epic.ts";
import { parseScenarios } from "../core/scenario.ts";
import { type Ctx, configAt, resolveEpic, worktreeOf } from "../epics.ts";
import { currentBranch } from "../git.ts";
import {
  describeResult,
  driverFor,
  green,
  loadBehaviors,
  type Result,
  runAll,
} from "../runner/run.ts";

/** Runs the behaviors (and the epic's scenarios) of a checkout. Green or red is never stored. */
export async function testCheckout(ctx: Ctx, checkout: string): Promise<Result> {
  const config = await configAt(ctx, checkout);
  const branch = await currentBranch(checkout);
  const epic = branch?.startsWith("epic/") ? parseEpicId(branch.slice(5)) : undefined;
  const scenarios = epic
    ? parseScenarios(await readFile(join(checkout, scenariosFile(epic)), "utf8").catch(() => ""))
    : [];
  return runAll(driverFor(config, checkout), await loadBehaviors(checkout), scenarios);
}

export async function testCommand(ctx: Ctx, epicArg: string | undefined): Promise<number> {
  const checkout =
    epicArg === undefined ? ctx.here : await worktreeOf(ctx, await resolveEpic(ctx, epicArg));
  const result = await testCheckout(ctx, checkout);
  console.log(describeResult(result));
  return green(result) ? 0 : 1;
}

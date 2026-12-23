import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { epicOfBranch, scenariosFile } from "../core/epic.ts";
import { parseScenarios } from "../core/scenario.ts";
import { type Ctx, configAt, factsOf, resolveEpic, workplaceOf } from "../epics.ts";
import { currentBranch } from "../git.ts";
import {
  describeResult,
  driverFor,
  green,
  loadBehaviors,
  type Result,
  runAll,
  runProductTests,
} from "../runner/run.ts";

/**
 * Runs the behaviors, the epic's scenarios and the product's own tests of a checkout. Green or red
 * is never stored.
 */
export async function testCheckout(ctx: Ctx, checkout: string): Promise<Result> {
  const config = await configAt(ctx, checkout);
  const epic = epicOfBranch(await currentBranch(checkout));
  const scenarios = epic
    ? parseScenarios(await readFile(join(checkout, scenariosFile(epic)), "utf8").catch(() => ""))
    : [];
  const result = await runAll(
    driverFor(config, checkout),
    await loadBehaviors(checkout),
    scenarios,
  );
  if (config.test) result.product = await runProductTests(config.test, checkout);
  return result;
}

export async function testCommand(ctx: Ctx, epicArg: string | undefined): Promise<number> {
  const checkout =
    epicArg === undefined
      ? ctx.here
      : await workplaceOf(ctx, await factsOf(ctx, await resolveEpic(ctx, epicArg)));
  const result = await testCheckout(ctx, checkout);
  console.log(describeResult(result));
  return green(result) ? 0 : 1;
}

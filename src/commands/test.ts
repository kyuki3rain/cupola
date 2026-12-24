import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { epicOfBranch, prototypeOf, scenariosFile } from "../core/epic.ts";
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
import { t } from "../say.ts";

/**
 * Runs the behaviors, the epic's scenarios and the product's own tests of a checkout; of a
 * prototype, the scenarios alone. Green or red is never stored.
 */
export async function testCheckout(ctx: Ctx, checkout: string): Promise<Result> {
  const config = await configAt(ctx, checkout);
  const branch = await currentBranch(checkout);
  const epic = epicOfBranch(branch);
  const scenarios = epic
    ? parseScenarios(await readFile(join(checkout, scenariosFile(epic)), "utf8").catch(() => ""))
    : [];
  const behaviors = await loadBehaviors(checkout);
  const driver = driverFor(config, checkout);
  // A rough prototype only has to carry the use cases; the rest of the product is not its concern.
  if (epic && branch === prototypeOf(epic)) return runAll(driver, [], scenarios, behaviors);
  const result = await runAll(driver, behaviors, scenarios);
  if (config.test) {
    // It may take minutes, or hang: whoever waits can tell which part is running.
    console.error(
      `${t("Running the product's tests", "製品のテストを流しています")}: ${config.test}`,
    );
    result.product = await runProductTests(config.test, checkout);
  }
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

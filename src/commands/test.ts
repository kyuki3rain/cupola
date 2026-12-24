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
 * prototype, the scenarios alone, which is all it has to pass. Green or red is never stored.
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
  if (config.test) result.product = await productOf(config.test, checkout);
  return result;
}

function productOf(command: string, checkout: string) {
  // It may take minutes, or hang: whoever waits can tell which part is running.
  console.error(`${t("Running the product's tests", "製品のテストを流しています")}: ${command}`);
  return runProductTests(command, checkout);
}

export async function testCommand(ctx: Ctx, epicArg: string | undefined): Promise<number> {
  const checkout =
    epicArg === undefined
      ? ctx.here
      : await workplaceOf(ctx, await factsOf(ctx, await resolveEpic(ctx, epicArg)));
  const result = await testCheckout(ctx, checkout);
  const passes = green(result);
  const { test } = await configAt(ctx, checkout);
  const rough = result.product === undefined && test !== undefined;
  // A prototype may break what the product keeps today, but whoever agrees to it has to know.
  if (rough) result.product = await productOf(test, checkout);
  console.log(describeResult(result));
  if (rough && !result.product?.passed)
    console.log(
      `\n${t(
        "The prototype may be offered all the same. But if a test fails because something the product keeps today would change, say so under what the AI decided in the brief",
        "プロトタイプはこのまま出せます。ただし、製品が今守っていることが変わるせいで落ちたテストがあれば、ブリーフの AI が決めた所に書いてください",
      )}`,
    );
  return passes ? 0 : 1;
}

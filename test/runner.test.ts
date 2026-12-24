import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { describeResult, green, type Result, runProductTests } from "../src/runner/run.ts";

const empty = (): Result => ({ behaviors: [], scenarios: [] });

test("the product's own tests count toward green or red", async () => {
  const passed = { ...empty(), product: await runProductTests("echo ok", tmpdir()) };
  assert.equal(green(passed), true);
  assert.match(describeResult(passed), /green The product's tests \(echo ok\)/);

  const failed = {
    ...empty(),
    product: await runProductTests("echo 'expected 404, got 500'; exit 1", tmpdir()),
  };
  assert.equal(green(failed), false);
  assert.match(describeResult(failed), /red {3}The product's tests[\s\S]*expected 404, got 500/);

  assert.equal(green(empty()), true, "no product tests configured is not red");
});

// An example of an adapter, which plays the test cases on a product. It is the same in any language.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** An ITF value as an ordinary one. */
export function value(v) {
  if (typeof v !== "object" || v === null) return v;
  if (Array.isArray(v)) return v.map(value);
  if ("#bigint" in v) return Number(v["#bigint"]);
  if ("#set" in v) return new Set(v["#set"].map(value));
  if ("#tup" in v) return v["#tup"].map(value);
  if ("#map" in v) return new Map(v["#map"].map(([k, x]) => [value(k), value(x)]));
  if ("tag" in v) return v.value?.["#tup"]?.length === 0 ? v.tag : { [v.tag]: value(v.value) };
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, value(x)]));
}

/** Of a value in the model, only the fields that the product showed. */
const shown = (told, seen) =>
  Object.getPrototypeOf(told ?? 0) === Object.prototype && typeof seen === "object" && seen !== null
    ? Object.fromEntries(Object.keys(seen).map((k) => [k, shown(told[k], seen[k])]))
    : told;

export const traces = (dir) =>
  readdirSync(dir)
    .filter((f) => f.endsWith(".itf.json"))
    .map((f) => ({ name: f, ...JSON.parse(readFileSync(join(dir, f), "utf8")) }));

/**
 * Plays one test case. `operations` has a function for each operation: it takes the arguments, works
 * the product, and returns what can be seen from outside as { variable: value }. Only what is
 * returned is compared, so leave out variables and fields the product does not show. `init` makes a
 * fresh product.
 */
export async function play(trace, operations) {
  for (const [i, state] of trace.states.entries()) {
    const operation = state["mbt::actionTaken"];
    const picks = Object.entries(state["mbt::nondetPicks"]).filter(([, p]) => p.tag === "Some");
    const args = Object.fromEntries(picks.map(([name, p]) => [name, value(p.value)]));
    const seen = await operations[operation](args);
    const at = `${trace.name}, state ${i}, after ${operation}(${JSON.stringify(args)})`;
    assert.ok(Object.keys(seen).length > 0, `${at}: nothing was compared`);
    const told = Object.fromEntries(trace.vars.map((name) => [name, value(state[name])]));
    assert.deepEqual(seen, shown(told, seen), at);
  }
}

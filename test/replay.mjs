// テストケースを製品で流す「つなぎ」の見本。ほかの言語でも同じことをします。
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** ITF の値を、ふつうの値にする。 */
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

/** モデルの値のうち、製品が見せたのと同じ項目だけ。 */
const shown = (told, seen) =>
  Object.getPrototypeOf(told ?? 0) === Object.prototype && typeof seen === "object" && seen !== null
    ? Object.fromEntries(Object.keys(seen).map((k) => [k, shown(told[k], seen[k])]))
    : told;

export const traces = (dir) =>
  readdirSync(dir)
    .filter((f) => f.endsWith(".itf.json"))
    .map((f) => ({ name: f, ...JSON.parse(readFileSync(join(dir, f), "utf8")) }));

/**
 * 一つの手順を流す。operations は、操作の名前ごとの関数。引数を受け取って製品を動かし、
 * 外から見えたものを { 変数の名前: 値 } で返す。返したものだけを比べるので、製品から見えない変数や
 * 項目は返さなくてよい。init は、まっさらな製品を用意する。
 */
export async function play(trace, operations) {
  for (const [i, state] of trace.states.entries()) {
    const operation = state["mbt::actionTaken"];
    const picks = Object.entries(state["mbt::nondetPicks"]).filter(([, p]) => p.tag === "Some");
    const args = Object.fromEntries(picks.map(([name, p]) => [name, value(p.value)]));
    const seen = await operations[operation](args);
    const at = `${trace.name} の ${i} 番目、${operation}(${JSON.stringify(args)}) のあと`;
    assert.ok(Object.keys(seen).length > 0, `${at}: 何も比べていません`);
    const told = Object.fromEntries(trace.vars.map((name) => [name, value(state[name])]));
    assert.deepEqual(seen, shown(told, seen), at);
  }
}

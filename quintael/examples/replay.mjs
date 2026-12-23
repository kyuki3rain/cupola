// テスト群を製品で流す「つなぎ」の見本。ほかの言語でも同じことをします。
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

export const traces = (dir) =>
  readdirSync(dir)
    .filter((f) => f.endsWith(".itf.json"))
    .map((f) => ({ name: f, ...JSON.parse(readFileSync(join(dir, f), "utf8")) }));

/**
 * 一つの手順を流す。operations は、操作の名前ごとの関数。引数を受け取って製品を動かし、
 * 外から見えたものを { 変数の名前: 値 } で返す。init は、まっさらな製品を用意する。
 */
export async function play(trace, operations) {
  const seen = trace.vars.filter((v) => !v.startsWith("mbt::"));
  for (const [i, state] of trace.states.entries()) {
    const operation = state["mbt::actionTaken"];
    const picks = Object.entries(state["mbt::nondetPicks"]).filter(([, p]) => p.tag === "Some");
    const args = Object.fromEntries(picks.map(([name, p]) => [name, value(p.value)]));
    assert.deepEqual(
      await operations[operation](args),
      Object.fromEntries(seen.map((name) => [name, value(state[name])])),
      `${i} 番目の ${operation}(${JSON.stringify(args)}) のあと`,
    );
  }
}

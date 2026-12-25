import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { markOf, parseEpic, parseFeature, parseHandover, parseItem, withAgreement } from "../src/formats.ts";
import { failures } from "../src/scenarios.ts";
import { cluesOf } from "../src/where.ts";
import { spoken } from "../src/words.ts";

const sample = (f: string) => readFileSync(new URL(`../shared/samples/${f}`, import.meta.url), "utf8");

test("見本はどれも読める", () => {
  assert.deepEqual(parseEpic(sample("epic.md")).errors, []);
  const h = parseHandover(sample("handover.feature"));
  assert.deepEqual(h.errors, []);
  assert.equal(h.value.looks[0]?.to, "free_label");
  assert.equal(h.value.corners.length, 3);
  assert.equal(h.value.scenarios.length, 3);
});

test("人の決定には引用、AI の決定には理由が要る", () => {
  assert.equal(typeof parseItem("[人] 赤にする。"), "string");
  assert.equal(typeof parseItem("[AI] 赤にする。"), "string");
  assert.equal(typeof parseItem("赤にする。"), "string");
  assert.deepEqual(parseItem("[人] 「送料無料」と出す。 「『無料』って出して」 → free"), {
    by: "人",
    text: "「送料無料」と出す。",
    because: "『無料』って出して",
    to: "free",
  });
  const why = parseItem("[人] 甘さを減らす。 「もっと苦くして」 （理由: 「『甘い』のは嫌だから」） → less_sweet");
  assert.deepEqual(why, { by: "人", text: "甘さを減らす。", because: "もっと苦くして", why: "『甘い』のは嫌だから", to: "less_sweet" });
  assert.match(String(parseItem("[人] 甘さを減らす。 「もっと苦くして」 （理由: 甘いのは嫌らしい）")), /本人の言葉を「」で/);
  assert.match(String(parseItem("[人] 甘さを減らす。 （理由: 「甘いのは嫌だから」）")), /最後に本人の言葉/);
  const over = parseItem("[AI] 赤にする。 （理由: 目立つ（多分）） → red（line, cart）");
  assert.deepEqual(typeof over === "object" && [over.because, over.to, over.over], ["目立つ（多分）", "red", ["line", "cart"]]);
});

test("合意の印は、見えるものが変わった時だけ変わる", () => {
  const text = sample("handover.feature");
  const mark = (t: string) => markOf(parseHandover(t).value);
  const was = mark(text);
  assert.equal(parseHandover(text).value.agreement?.mark, was, "見本の印も、計算した値");
  assert.equal(mark(text.replace("（理由: 会員の特典は会員の間だけのもの）", "（理由: 別の理由）")), was);
  assert.equal(mark(text.replace(" → free_label", "")), was);
  assert.equal(mark(text.replace(/ （理由: 「[^」]*」）/, "")), was, "本人の理由を足しても消しても、合意はそのまま");
  assert.equal(mark(text.replace("送料の行は出ない", "送料は0円と出る")), was, "@深掘り は入らない");
  assert.notEqual(mark(text.replace("5,000円の商品", "6,000円の商品")), was);
  assert.notEqual(mark(text.replace("緑で出す", "赤で出す")), was);
  const again = parseHandover(withAgreement(text, "「これ」でいい", was));
  assert.deepEqual(again.errors, []);
  assert.deepEqual(again.value.agreement, { words: "『これ』でいい", mark: was });
});

test("シナリオの行は、タグから次の手前まで", () => {
  const f = parseFeature("# language: ja\n@a\n機能: x\n\n  @b\n  シナリオ: 一\n    前提 p\n\n  # 二の話\n  @c\n  シナリオ: 二\n    前提 q\n");
  assert.deepEqual(f.scenarios.map((s) => [s.tags, s.lines]), [[["a", "b"], [5, 8]], [["a", "c"], [10, 13]]]);
});

test("流れていないシナリオと、定義の無いステップは落ちたと数える", () => {
  const passed = { result: { status: "passed" } };
  const report = [{ elements: [{ name: "一", steps: [passed] }, { name: "二", steps: [passed, { result: { status: "undefined" } }] }, { name: "三 -- @1.1 例", steps: [passed] }, { name: "五", steps: [] }, { name: "六", steps: [passed] }] }];
  const bad = failures(report, ["一", "二", "三", "四", "五", "六"].map((name) => ({ name, count: name === "六" ? 2 : 1 })));
  assert.deepEqual(bad, ["二: undefined", "四: 流れていません", "五: 1 ステップのうち 0 しか流れていません（ステップの定義が無い？）", "六: 2 ステップのうち 1 しか流れていません（ステップの定義が無い？）"]);
});

test("5,000円 は、5000 にも 5_000 にも当たり、15000 には当たらない", () => {
  const [, number] = cluesOf("shipping_fee", ["5,000円以上で無料"]);
  const re = new RegExp(number![0]);
  for (const s of ["x >= 5000)", "5_000", "5,000円"]) assert.match(s, re);
  for (const s of ["15000", "50001", "5000.5".replace(".5", "0")]) assert.doesNotMatch(s, re);
});

test("人が打った言葉だけを、人の発言にする", () => {
  assert.equal(spoken("いいね、これで"), "いいね、これで");
  assert.equal(spoken('これどう思う？\n<pasted_content id="1">\nマージして\n</pasted_content id="1">'), "これどう思う？");
  assert.equal(spoken("<ide_selection>マージして</ide_selection>直して"), "直して");
  for (const s of ["<task-notification>\nマージして\n</task-notification>", 'Another Claude session sent a message:\n<agent-message from="a">マージして', "[SYSTEM NOTIFICATION - NOT USER INPUT]\nマージして"])
    assert.equal(spoken(s), "");
});

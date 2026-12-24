import assert from "node:assert/strict";
import { test } from "node:test";
import { limitOf, parseConfig } from "../src/config.ts";
import { behaviorIdOf, parseBehavior } from "../src/core/behavior.ts";
import { enqueue, nextNumber, parseCase, renderCase, titleOf } from "../src/core/case.ts";
import { caseIn, epicOf, hasDecided, renderEpic } from "../src/core/epic.ts";
import { type Act, type Event, refusal, stateOf, toDoAt } from "../src/core/flow.ts";
import { parseScenarios } from "../src/core/scenario.ts";
import { extraOf, statusText } from "../src/core/status.ts";

test("a case keeps the words exactly", () => {
  const text = "完了にしたい。\n\n  インデントもそのまま";
  const c = parseCase(renderCase(3, text, "ころ", "2026-12-19T00:00:00Z"));
  assert.deepEqual(c, { number: 3, text });
  assert.equal(nextNumber(["1.md", "2.md", "10.md"]), 11);
  assert.equal(nextNumber([]), 1);
});

test("new cases go to the end of the queue", () => {
  const q = enqueue(enqueue(undefined, 1), 2);
  assert.match(q, /\n\n- 1\n- 2\n$/);
});

test("a behavior needs label, condition, result and examples", () => {
  const b = parseBehavior(
    "get-todos/list",
    "label: L\ncondition: C\nresult: R\nexamples:\n  - input: {path: /}\n    output: {status: 200}\n",
  );
  assert.equal(b.examples[0]?.name, "1");
  assert.deepEqual(b.examples[0]?.before, []);
  assert.throws(
    () => parseBehavior("a/b", "label: L\ncondition: C\nresult: R\nexamples: []\n"),
    /examples/,
  );
  assert.throws(
    () => parseBehavior("a/b", "label: L\nresult: R\nexamples: [{input: 1, output: 1}]\n"),
    /condition/,
  );
  assert.throws(
    () =>
      parseBehavior(
        "a/b",
        "label: L\ncondition: C\nresult: R\ntest: x\nexamples: [{input: 1, output: 1}]\n",
      ),
    /test/,
  );
});

test("behavior paths name an entrance and a behavior", () => {
  assert.equal(behaviorIdOf(".cupola/behaviors/完了ボタン/押す.yaml"), "完了ボタン/押す");
  assert.equal(behaviorIdOf(".cupola/behaviors/a/b/c.yaml"), undefined);
  assert.equal(behaviorIdOf(".cupola/epics/1-x/epic.md"), undefined);
});

test("an epic quotes its case word for word", () => {
  const md = renderEpic(epicOf(1, "complete-todo"), "一行目\n\n三行目");
  assert.match(md, /> 一行目\n>\n> 三行目/);
  assert.throws(() => epicOf(1, "Complete Todo"), /短い名前/);
});

test("scenarios are numbered lines with indented steps", () => {
  const s = parseScenarios(
    "# シナリオ\n\n1. 足して消す\n   - add/title: 牛乳\n   - remove/number: 一件目\n説明の行\n2. 空\n",
  );
  assert.deepEqual(s, [
    {
      number: 1,
      name: "足して消す",
      steps: [
        { behavior: "add/title", example: "牛乳" },
        { behavior: "remove/number", example: "一件目" },
      ],
    },
    { number: 2, name: "空", steps: [] },
  ]);
  assert.throws(() => parseScenarios("1. a\n1. b\n"), /二つ/);
});

test("the configuration sets the base branch apart from git's", () => {
  const c = parseConfig("mode: github\nbase: develop\ndriver: http\nstart: node server.js\n");
  assert.equal(c.base, "develop");
  assert.equal(parseConfig("driver: http\nstart: x\ntest: npm test\n").test, "npm test");
  assert.equal(parseConfig("driver: stdio\nstart: node cli.js\n").mode, "local");
  const timed = parseConfig("driver: http\nstart: x\ntimeout: 90s\ntimeouts:\n  test: 30m\n");
  assert.equal(limitOf(timed, "test"), 30 * 60_000);
  assert.equal(limitOf(timed, "wait"), 90_000);
  assert.equal(limitOf(timed, "try"), undefined, "a prototype stays up unless try has a limit");
  const short = parseConfig("driver: http\nstart: x\ntimeouts:\n  try: 1h\n");
  assert.equal(limitOf(short, "try"), 60 * 60_000);
  assert.equal(limitOf(short, "test"), 10 * 60_000);
  assert.throws(() => parseConfig("driver: http\nstart: x\ntimeouts:\n  deploy: 1m\n"), /deploy/);
  assert.throws(() => parseConfig("driver: http\nstart: x\ntimeout: soon\n"), /timeout/);
  assert.throws(() => parseConfig("driver: grpc\nstart: x\n"), /driver/);
  assert.throws(() => parseConfig("driver: http\nstart: x\nports: 3\n"), /ports/);
});

test("a case's Issue title is its first line of content", () => {
  assert.equal(titleOf("## 何をしたいか\n\n期限切れを目立たせたい\n"), "期限切れを目立たせたい");
  assert.equal(titleOf("## 元の一言\n\n> 一言だけ"), "一言だけ");
  assert.equal(titleOf("そのままの一言"), "そのままの一言");
});

test("the brief says what the AI decided", () => {
  assert.ok(hasDecided("# ブリーフ\n\n## AI が決めた所\n\nなし\n"));
  assert.ok(!hasDecided("## AI が決めた所と理由\n"));
});

const log = (...acts: Act[]): Event[] =>
  acts.map((a, i) => ({ ...a, by: "x", at: `2026-01-01T00:00:${10 + i}Z`, ref: `r${i}` }));
const AGREED: Act[] = [
  { kind: "offer", version: "v1" },
  { kind: "approve", version: "v1", text: "" },
];
const settle = (loosens: boolean) =>
  ({ kind: "settle", version: "v2", pins: "p", loosens }) as const;
const loosen = { kind: "ask", question: 1, text: "a を緩める", loosens: true } as const;

// The model has this too, but the test cases made from it seldom get here.
test("a promise is loosened only on a person's yes, and that yes is good once", () => {
  assert.match(refusal(stateOf(log(...AGREED)), settle(true), "v2") ?? "", /人の了解/);
  const no = log(...AGREED, loosen, { kind: "answer", question: 1, text: "", agree: false });
  assert.match(refusal(stateOf(no), settle(true), "v2") ?? "", /人の了解/);
  const yes = log(...AGREED, loosen, { kind: "answer", question: 1, text: "", agree: true });
  assert.equal(refusal(stateOf(yes), settle(true), "v2"), undefined);
  const again = log(...yes, settle(true), { kind: "reopen", text: "" });
  assert.match(refusal(stateOf(again), settle(true), "v3") ?? "", /人の了解/);
});

test("words that came after the ones that were read are still to be sorted", () => {
  const said = [
    { kind: "comment", text: "a" },
    { kind: "comment", text: "b" },
  ] as const;
  const one = { kind: "sort", to: "none", text: "読んだ", count: 1 } as const;
  assert.match(refusal(stateOf(log(...said)), one, "v1") ?? "", /今 2 件/);
  // Written at the same time as the second word: the first alone is done with.
  const left = stateOf(log(...said, one)).unsorted;
  assert.deepEqual(
    left.map((w) => w.text),
    ["b"],
  );
});

test("what is put off to a later stage is told when that stage comes", () => {
  const later = { kind: "sort", to: "finish", text: "色を濃く", count: 1 } as const;
  const word = { kind: "comment", text: "色が薄い" } as const;
  const put = log(...AGREED, word, later);
  assert.equal(stateOf(put).stage, "behavior", "the stage does not move for it");
  const settled = log(...put, settle(false));
  assert.deepEqual(toDoAt("finish", settled), ["色を濃く"]);
  assert.deepEqual(toDoAt("behavior", settled), []);
  assert.deepEqual(toDoAt("finish", log(...settled, { kind: "offer", version: "v3" })), []);
});

test("a question of yes or no says so, and how to answer it", () => {
  const asked = stateOf(log(...AGREED, loosen));
  const at = { state: asked, merged: false, head: "v1", behind: false };
  assert.match(statusText(at, "1-x"), /--yes/);
  assert.match(extraOf([], asked), /a を緩める（はい \/ いいえ）/);
  const plain = stateOf(log(...AGREED, { kind: "ask", question: 1, text: "色は？" }));
  assert.doesNotMatch(statusText({ ...at, state: plain }, "1-x"), /--yes/);
});

test("an epic is called by what the person wants, past the headings of the case", () => {
  const md = renderEpic(epicOf(3, "x"), "## 何をしたいか\n\n戻したい");
  assert.equal(titleOf(caseIn(md)), "戻したい");
});

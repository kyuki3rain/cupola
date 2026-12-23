import assert from "node:assert/strict";
import { test } from "node:test";
import { limitOf, parseConfig } from "../src/config.ts";
import { behaviorIdOf, changesOf, parseBehavior } from "../src/core/behavior.ts";
import { enqueue, nextNumber, parseCase, renderCase, titleOf } from "../src/core/case.ts";
import { briefSection, epicOf, missingBriefHeadings, renderEpic } from "../src/core/epic.ts";
import { closingOf, type Review, roundOf, stageOf } from "../src/core/review.ts";
import { parseScenarios } from "../src/core/scenario.ts";

const review = (kind: Review["kind"], at: string, commit = "h1", text = ""): Review => ({
  kind,
  text,
  commit,
  by: "ころ",
  at,
  via: "cli",
  ref: `cli-${at}`,
});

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

test("the brief has its three headings", () => {
  assert.deepEqual(missingBriefHeadings("## AI が決めた所\n## シナリオで通らない振る舞い\n"), [
    "レビューコメントの振り分け",
  ]);
});

test("an epic's stage follows from its facts", () => {
  const base = { sealed: true, merged: false, agreed: false, head: "h1", reviews: [] as Review[] };
  assert.equal(stageOf({ ...base, sealed: false }), "creating");
  assert.equal(stageOf(base), "prototype");
  const asked = [review("comment", "1"), review("request-changes", "2")];
  assert.equal(stageOf({ ...base, reviews: asked }), "fixing");
  assert.equal(stageOf({ ...base, head: "h2", reviews: asked }), "prototype");
  const approved = [...asked, review("approve", "3", "h2")];
  assert.equal(stageOf({ ...base, head: "h2", reviews: approved }), "approved");
  assert.equal(
    stageOf({ ...base, head: "h3", reviews: approved }),
    "prototype",
    "an approve is of the commit it saw, not of what came after",
  );
  const agreed = { ...base, agreed: true, reviews: approved };
  assert.equal(stageOf({ ...agreed, head: "e1" }), "building");
  const back = [...approved, review("request-changes", "4", "e1")];
  assert.equal(stageOf({ ...agreed, head: "e1", reviews: back }), "reworking");
  assert.equal(stageOf({ ...agreed, head: "e2", reviews: back }), "building");
  assert.equal(stageOf({ ...base, merged: true }), "merged");
});

test("changes to the documents are worked out from the documents", () => {
  const b = (id: string, result: string, output = "x") => ({
    id,
    label: id,
    condition: "押したとき",
    result,
    examples: [{ name: "牛乳", before: [], input: {}, output }],
  });
  const was = [b("a/gone", "消える"), b("a/kept", "同じ"), b("a/said", "消える", "y")];
  const now = [b("a/kept", "同じ"), b("a/new", "出る"), b("a/said", "残る", "z")];
  assert.deepEqual(changesOf(was, was), []);
  assert.deepEqual(
    changesOf(was, now).map((c) => c.text),
    [
      "削除 a/gone: 押したとき → 消える",
      "追加 a/new: 押したとき → 出る",
      "変更 a/said: 結果「消える」→「残る」、例（牛乳 を変更）",
    ],
  );
});

test("a section of the brief ends at the next heading", () => {
  const brief = "## AI が決めた所\n\na/b\n\n## 合意のあとに直した所\n\nc/d\n\n## ほか\n\ne/f\n";
  assert.equal(briefSection(brief, "合意のあとに直した所").trim(), "c/d");
  assert.equal(briefSection(brief, "無い"), "");
});

test("a round is the comments since the last closing review", () => {
  const rs = [
    review("comment", "1", "h1", "a"),
    review("request-changes", "2", "h1"),
    review("comment", "3", "h2", "b"),
    review("approve", "4", "h2"),
  ];
  const closing = closingOf(rs, "h2");
  assert.equal(closing?.kind, "approve");
  assert.deepEqual(
    roundOf(rs, closing as Review).map((r) => r.text),
    ["b", ""],
  );
  assert.equal(closingOf(rs, "h3"), undefined);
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

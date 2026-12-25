import assert from "node:assert/strict";
import { test } from "node:test";
import { limitOf, parseConfig } from "../src/config.ts";
import { linksIn, missing, promisesIn } from "../src/core/behavior.ts";
import { enqueue, nextNumber, parseCase, renderCase, titleOf } from "../src/core/case.ts";
import { caseIn, epicOf, renderEpic } from "../src/core/epic.ts";
import { type Act, type Event, refusal, stateOf, toDoAt } from "../src/core/flow.ts";
import { parseScenarios } from "../src/core/scenario.ts";
import { extraOf, statusText } from "../src/core/status.ts";
import { speak } from "../src/say.ts";

test("a case keeps the words exactly", () => {
  const text = "I want it done.\n\n  完了: indented";
  const c = parseCase(renderCase(3, text, "koro", "2026-12-19T00:00:00Z"));
  assert.deepEqual(c, { number: 3, text });
  assert.equal(nextNumber(["1.md", "2.md", "10.md"]), 11);
  assert.equal(nextNumber([]), 1);
});

test("new cases go to the end of the queue", () => {
  const q = enqueue(enqueue(undefined, 1), 2);
  assert.match(q, /\n\n- 1\n- 2\n$/);
});

test("a link to a test says nothing new of the behavior; its text does", () => {
  const text = 'ael.Requirement("a") {\n    statement = "A."\n}\n';
  const gap =
    'impl.Bind(ref.requirement("a")) {\n    unverified = [impl.Gap { reason = "later" }]\n}\n';
  const bound = 'impl.Bind(ref.requirement("a")) { verified_by = [impl.file("a.test.ts")] }\n';
  assert.deepEqual(promisesIn(`import ael\n# note\n${gap}${text}`), promisesIn(bound + text));
  assert.notDeepEqual(promisesIn(text), promisesIn(text.replace("A.", "B.")));
  assert.deepEqual(missing(["a", "a", "b"], ["a", "c"]), ["a", "b"]);
  const pins = '{"entities":{"requirement.a":{"verifier_files":{"a.qnt":{},"a.test.ts":{}}}}}';
  assert.deepEqual(linksIn(pins), ["requirement.a a.qnt", "requirement.a a.test.ts"]);
  assert.deepEqual(linksIn(""), []);
});

test("an epic quotes its case word for word", () => {
  const md = renderEpic(epicOf(1, "complete-todo"), "line one\n\nline three");
  assert.match(md, /> line one\n>\n> line three/);
  assert.throws(() => epicOf(1, "Complete Todo"), /short name/);
});

test("scenarios are numbered lines; what is beneath is for people", () => {
  const s = parseScenarios(
    "# Scenarios\n\n1. Go on the next day\n   1. Close the page\n   - Reset asks first (the person)\na line of prose\n2. Empty\n",
  );
  assert.deepEqual(s, [
    { number: 1, name: "Go on the next day" },
    { number: 2, name: "Empty" },
  ]);
  assert.throws(() => parseScenarios("1. a\n1. b\n"), /two scenarios/);
});

test("the configuration sets the base branch apart from git's", () => {
  const c = parseConfig("mode: github\nbase: develop\ntest: npm test\n");
  assert.equal(c.base, "develop");
  assert.equal(c.test, "npm test");
  assert.equal(parseConfig("").mode, "local");
  const timed = parseConfig("timeout: 90s\ntimeouts:\n  merge: 30m\n");
  assert.equal(limitOf(timed, "merge"), 30 * 60_000);
  assert.equal(limitOf(timed, "settle"), 90_000);
  assert.equal(limitOf(timed, "wait"), 8 * 60 * 60_000, "people may be away for hours");
  assert.throws(() => parseConfig("timeouts:\n  deploy: 1m\n"), /deploy/);
  assert.throws(() => parseConfig("timeout: soon\n"), /timeout/);
  assert.throws(() => parseConfig("mode: gitlab\n"), /mode/);
  assert.throws(() => parseConfig("ports: 3\n"), /ports/);
});

test("a case's Issue title is its first line of content", () => {
  assert.equal(titleOf("## What I want to do\n\nSee what is overdue\n"), "See what is overdue");
  assert.equal(titleOf("## What was first said\n\n> Just this"), "Just this");
  assert.equal(titleOf("As it is"), "As it is");
});

const log = (...acts: Act[]): Event[] =>
  acts.map((a, i) => ({ ...a, by: "x", at: `2026-01-01T00:00:${10 + i}Z`, ref: `r${i}` }));
const AGREED: Act[] = [
  { kind: "offer", version: "v1" },
  { kind: "approve", version: "v1", text: "" },
];
const settle = (loosens: boolean) => ({ kind: "settle", version: "v2", loosens }) as const;
const loosen = { kind: "ask", question: 1, text: "loosen a", loosens: true } as const;

// The model has this too, but the test cases made from it seldom get here.
test("a promise is loosened only on a person's yes, and that yes is good once", () => {
  assert.match(refusal(stateOf(log(...AGREED)), settle(true), "v2") ?? "", /a person's consent/);
  const no = log(...AGREED, loosen, { kind: "answer", question: 1, text: "", agree: false });
  assert.match(refusal(stateOf(no), settle(true), "v2") ?? "", /said no/);
  const byWords = { ...settle(true), asked: "make it so" };
  assert.equal(refusal(stateOf(log(...AGREED)), byWords, "v2"), undefined, "asked for already");
  assert.match(refusal(stateOf(no), byWords, "v2") ?? "", /said no/);
  const yes = log(...AGREED, loosen, { kind: "answer", question: 1, text: "", agree: true });
  assert.equal(refusal(stateOf(yes), settle(true), "v2"), undefined);
  const again = log(...yes, settle(true), { kind: "reopen", text: "" });
  assert.match(refusal(stateOf(again), settle(true), "v3") ?? "", /a person's consent/);
});

test("words that came after the ones that were read are still to be sorted", () => {
  const said = [
    { kind: "comment", text: "a" },
    { kind: "comment", text: "b" },
  ] as const;
  const one = { kind: "sort", to: "none", text: "read", count: 1 } as const;
  assert.match(refusal(stateOf(log(...said)), one, "v1") ?? "", /said 2 things/);
  // Written at the same time as the second word: the first alone is done with.
  const left = stateOf(log(...said, one)).unsorted;
  assert.deepEqual(
    left.map((w) => w.text),
    ["b"],
  );
});

test("what is put off to a later stage is told when that stage comes", () => {
  const later = { kind: "sort", to: "finish", text: "darker", count: 1 } as const;
  const word = { kind: "comment", text: "too faint" } as const;
  const put = log(...AGREED, word, later);
  assert.equal(stateOf(put).stage, "behavior", "the stage does not move for it");
  const settled = log(...put, settle(false));
  assert.deepEqual(toDoAt("finish", settled), ["darker"]);
  assert.deepEqual(toDoAt("behavior", settled), []);
  assert.deepEqual(toDoAt("finish", log(...settled, { kind: "offer", version: "v3" })), []);
});

test("a question of yes or no says so, and how to answer it", () => {
  const asked = stateOf(log(...AGREED, loosen));
  const at = { state: asked, merged: false, head: "v1", behind: false };
  assert.match(statusText(at, "1-x"), /--yes/);
  assert.match(extraOf([], asked), /loosen a \(yes \/ no\)/);
  const plain = stateOf(log(...AGREED, { kind: "ask", question: 1, text: "Which color?" }));
  assert.doesNotMatch(statusText({ ...at, state: plain }, "1-x"), /--yes/);
});

test("an epic is called by what the person wants, past the headings of the case", () => {
  const md = renderEpic(epicOf(3, "x"), "## What I want to do\n\nUndo it");
  assert.equal(titleOf(caseIn(md)), "Undo it");
});

test("Cupola speaks Japanese where that is set, and English everywhere else", () => {
  const said = (language: string) => {
    speak(parseConfig(`language: ${language}\n`).language);
    try {
      return statusText({ state: stateOf([]), merged: true, head: "v1", behind: false }, "1-x");
    } finally {
      speak("en");
    }
  };
  assert.equal(said("ja"), "**マージ済み**");
  assert.equal(said("en"), "**Merged**");
  assert.equal(said("fr"), "**Merged**");
  assert.equal(parseConfig("").language, "en");
});

// The test cases Quintael made from .quintael/models, played against the flow's core.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { type Act, apply, mergeRefusal, openQuestions, refusal, START } from "../src/core/flow.ts";
import { play, traces } from "./replay.mjs";

/** What the models pick, by the names their operations give it. */
interface Picks {
  ready: boolean;
  needsFix: boolean;
  named: "Newest" | "Older";
  words: boolean;
  q: string;
  yes: boolean;
  goal: "UseCase" | "Behavior" | "Finish";
  weakens: boolean;
  asked: boolean;
}

const suite = (name: string) =>
  traces(fileURLToPath(new URL(`../.quintael/testcases/${name}`, import.meta.url)));

/** An epic as its log makes it, with the newest version of the work told from outside. */
function epic() {
  let state = START;
  let version = 0;
  let recorded = 0;
  const record = (a: Act) => {
    const at = String(recorded++).padStart(6, "0");
    state = apply(state, { ...a, by: "x", at, ref: at });
  };
  return {
    get state() {
      return state;
    },
    head: () => `v${version}`,
    commit: () => `v${++version}`,
    record,
    /** Records the act unless it is refused. */
    act(a: Act): boolean {
      if (refusal(state, a, `v${version}`) !== undefined) return false;
      record(a);
      return true;
    },
  };
}
type Epic = ReturnType<typeof epic>;

/** Takes an epic to the finish, where a version is reviewed and then merged. */
function toFinish(e: Epic) {
  e.act({ kind: "offer", version: e.head() });
  e.act({ kind: "approve", version: e.head(), text: "" });
  assert.ok(e.act({ kind: "settle", version: e.head(), loosens: false }));
}

const number = (version: string | undefined) => (version ? Number(version.slice(1)) : -1);

test("there are test cases of both models", () => {
  assert.ok(suite("review").length > 0 && suite("stages").length > 0);
});

for (const trace of suite("review"))
  test(`review ${trace.name}`, async () => {
    let e = epic();
    let behind = false;
    let merged = -1;
    const done = () => merged !== -1;
    const seen = (last: { result: string } | undefined) => ({
      version: number(e.head()),
      shown: number(e.state.offered),
      agreement: { at: number(e.state.finish) },
      unsorted: e.state.unsorted.length > 0,
      behind,
      merged,
      ...(last ? { last } : {}),
    });
    /** Merged epics take nothing more; the command says so from git before it asks the core. */
    const unlessDone = (act: () => string) => seen({ result: done() ? "Done" : act() });
    const say = (a: Act) => () => {
      e.record(a);
      return "Ok";
    };
    await play<Picks>(trace, {
      init: () => {
        e = epic();
        toFinish(e);
        behind = false;
        merged = -1;
        return seen(undefined);
      },
      commit: () =>
        unlessDone(() => {
          e.commit();
          return "Ok";
        }),
      offer: ({ ready }) =>
        unlessDone(() => {
          // What is not ready is stopped by the command, which makes the version but offers none.
          const why = refusal(e.state, { kind: "offer", version: "" }, "");
          if (why) return "Unsorted";
          const version = e.commit();
          if (!ready) return "NotReady";
          assert.ok(e.act({ kind: "offer", version }));
          return "Ok";
        }),
      sort: ({ needsFix }) =>
        unlessDone(() =>
          e.act({
            kind: "sort",
            to: needsFix ? "finish" : "none",
            text: "",
            count: e.state.unsorted.length,
          })
            ? "Ok"
            : "Quiet",
        ),
      reopen: () =>
        unlessDone(() => {
          assert.ok(e.act({ kind: "reopen", text: "" }));
          // People's words may wait in between: they do not stop the stage from coming round.
          const settle = { kind: "settle", version: e.head(), loosens: false } as const;
          e.record(settle);
          return "Ok";
        }),
      takeInBase: () =>
        unlessDone(() => {
          if (!behind) return "Quiet";
          e.commit();
          behind = false;
          return "Ok";
        }),
      approve: ({ named, words }) =>
        unlessDone(() => {
          const version = named === "Newest" ? e.head() : "v-old";
          const act = { kind: "approve", version, text: words ? "color" : "" } as const;
          const refused = refusal(e.state, act, e.head());
          // One that is refused is recorded for its words alone.
          if (!refused || words) e.record(refused ? { ...act, refused } : act);
          if (!refused) return "Ok";
          return /not the newest version/.test(refused) ? "Stale" : "NotShown";
        }),
      sendBack: () => unlessDone(say({ kind: "request-changes", text: "not this" })),
      say: () => unlessDone(say({ kind: "comment", text: "color" })),
      unsay: () => unlessDone(() => (e.act({ kind: "unsay", text: "" }) ? "Ok" : "Quiet")),
      merge: () =>
        unlessDone(() => {
          const why = mergeRefusal(e.state, e.head(), behind);
          if (!why) {
            merged = number(e.head());
            return "Ok";
          }
          if (/not sorted/.test(why)) return "Unsorted";
          return /base branch/.test(why) ? "Behind" : "NotAgreed";
        }),
      baseMoves: () => {
        behind = !done();
        return seen({ result: "Quiet" });
      },
    });
  });

for (const trace of suite("stages"))
  test(`stages ${trace.name}`, async () => {
    let e = epic();
    let merged = false;
    /** The model's questions, and its one loosening, by their numbers here. */
    let asked = new Map<string, number>();
    let loosening = 0;
    let next = 1;
    const questionState = (q: string) => {
      const at = e.state.questions.find((x) => x.number === asked.get(q))?.state;
      return at === "open" ? "Open" : at === "answered" ? "Answered" : "Unasked";
    };
    const STAGE = { "use-case": "UseCase", behavior: "Behavior", finish: "Finish" };
    const seen = (last: { result: string } | undefined) => ({
      stage: merged ? "Merged" : STAGE[e.state.stage],
      useCaseAgreed: e.state.useCase !== undefined,
      fixed: e.state.settled !== undefined,
      finishAgreed: e.state.finish !== undefined,
      questions: new Map(["q1", "q2"].map((q) => [q, questionState(q)])),
      loosening: openQuestions(e.state).some((q) => q.loosens)
        ? "Proposed"
        : e.state.mayLoosen
          ? "Allowed"
          : e.state.mayNotLoosen
            ? "Refused"
            : "NoLoosening",
      unsorted: e.state.unsorted.length > 0,
      ...(last ? { last } : {}),
    });
    /** Acts, or tells the model's word for why not. */
    const does = (a: Act, no: (why: string) => string) => {
      const why = merged ? "merged" : refusal(e.state, a, e.head());
      if (why === undefined) e.record(a);
      return seen({ result: why === undefined ? "Ok" : no(why) });
    };
    const agree = (stage: string) => (words: boolean) => {
      if (merged || e.state.stage !== stage) return seen({ result: "WrongStage" });
      // The round that leads to it is the other model's: here the version has been offered.
      e.record({ kind: "offer", version: e.head() });
      const act = { kind: "approve", version: e.head(), text: words ? "color" : "" } as const;
      return does(act, String);
    };
    const wrong = () => "WrongStage";
    const nothing = () => "NothingAsked";
    const SORT = { UseCase: "use-case", Behavior: "behavior", Finish: "finish" } as const;
    await play<Picks>(trace, {
      init: () => {
        e = epic();
        merged = false;
        asked = new Map();
        loosening = 0;
        next = 1;
        return seen(undefined);
      },
      agreeUseCase: ({ words }) => agree("use-case")(words),
      agreeFinish: ({ words }) => agree("finish")(words),
      say: () => does({ kind: "comment", text: "color" }, wrong),
      sendBack: () => does({ kind: "request-changes", text: "not this" }, wrong),
      answer: ({ q }) =>
        does({ kind: "answer", question: asked.get(q) ?? 0, text: "a" }, () =>
          merged ? "WrongStage" : "NothingAsked",
        ),
      decide: ({ yes }) =>
        does({ kind: "answer", question: loosening, text: "", agree: yes }, nothing),
      sort: ({ goal, needsFix }) =>
        does(
          {
            kind: "sort",
            to: needsFix ? SORT[goal] : "none",
            text: "",
            count: e.state.unsorted.length,
          },
          nothing,
        ),
      ask: ({ q }) => {
        if (merged || e.state.stage === "use-case") return seen({ result: "WrongStage" });
        if (questionState(q) !== "Unasked") return seen({ result: "NothingAsked" });
        asked.set(q, next);
        return does({ kind: "ask", question: next++, text: q }, String);
      },
      withdraw: ({ q }) =>
        does({ kind: "withdraw", question: asked.get(q) ?? 0, text: "" }, nothing),
      loosen: () => {
        const act = { kind: "ask", question: next, text: "l", loosens: true } as const;
        const shown = does(act, (why) =>
          /waiting for its reply/.test(why) ? "NothingAsked" : "WrongStage",
        );
        if (shown.last?.result === "Ok") loosening = next++;
        return shown;
      },
      dropLoosening: () => does({ kind: "withdraw", question: loosening, text: "" }, nothing),
      reopen: () => does({ kind: "reopen", text: "" }, wrong),
      fix: ({ ready, weakens, asked }) => {
        const act = {
          kind: "settle",
          version: e.head(),
          loosens: weakens,
          asked: asked ? "do it" : "",
        } as const;
        // Whether the requirements hold together is asked last, by the command.
        const why = merged ? "This is not the behavior stage" : refusal(e.state, act, e.head());
        if (why?.includes("behavior stage")) return seen({ result: "WrongStage" });
        if (why?.includes("not sorted")) return seen({ result: "Unsorted" });
        if (why?.includes("waiting for an answer")) return seen({ result: "StillOpen" });
        if (!ready) return seen({ result: "NotReady" });
        return does(act, () => "NeedsConsent");
      },
      merge: () => {
        if (merged || e.state.stage !== "finish") return seen({ result: "WrongStage" });
        const why = mergeRefusal(e.state, e.head(), false);
        merged = why === undefined;
        return seen({
          result: merged ? "Ok" : why?.includes("not sorted") ? "Unsorted" : "NotAgreed",
        });
      },
    });
  });

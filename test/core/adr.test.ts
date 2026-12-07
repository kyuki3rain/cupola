import { describe, expect, it } from "vitest";
import { pendingAdrs } from "../../src/core/adr.js";
import { derive } from "../../src/core/derive.js";
import type { Event } from "../../src/core/events.js";
import { choice, question, spec, work } from "./builders.js";

const pending = (events: Event[], recorded: string[] = []) =>
  pendingAdrs(events, derive(events, { trusted: () => true }), new Set(recorded));

describe("adr pending", () => {
  it("lists an answer that departed from the recommendation, with the reason", () => {
    const events = [
      question("q1", work("e1")),
      question("q2", spec("e1", "s1")),
      choice("q1", "b", "alice", "invitations never expire"),
      choice("q2", "a", "alice", undefined),
    ];
    expect(pending(events)).toEqual([
      {
        message: "q1",
        about: "work:e1",
        text: "which?",
        recommended: "a",
        chosen: "b",
        options: [{ key: "a" }, { key: "b" }],
        by: "alice",
        why: "invitations never expire",
      },
    ]);
  });

  it("leaves out the recommendation chosen, the unanswered, messages with none, and the recorded", () => {
    const events = [
      question("q1", work("e1")),
      question("q2", work("e1")),
      question("q3", work("e1")),
      question("q4", work("e1"), { recommendation: undefined }),
      choice("q1", "a", "alice", undefined),
      choice("q3", "b", "alice", "because"),
      choice("q4", "b", "alice", undefined),
    ];
    expect(pending(events).map((p) => p.message)).toEqual(["q3"]);
    expect(pending(events, ["q3"])).toEqual([]);
  });

  it("does not count a choice of someone who is not trusted", () => {
    const events = [question("q1", work("e1")), choice("q1", "b", "mallory", "why")];
    const d = derive(events, { trusted: (p) => p === "alice" });
    expect(pendingAdrs(events, d, new Set())).toEqual([]);
  });
});

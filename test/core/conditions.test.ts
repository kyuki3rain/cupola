import { describe, expect, it } from "vitest";
import { holds, parseCondition } from "../../src/core/conditions.js";
import { derive } from "../../src/core/derive.js";
import type { Event } from "../../src/core/events.js";
import type { Log } from "../../src/core/log.js";
import { waitUntil } from "../../src/core/wait.js";
import {
  choice,
  createEpic,
  ev,
  merged,
  openChange,
  person,
  project,
  question,
  spec,
  work,
} from "./builders.js";

const d = (events: Event[]) => derive(events, { trusted: () => true });
const check = (text: string, events: Event[]) => holds(parseCondition(text), d(events));

describe("conditions", () => {
  it("parses the closed set and refuses the rest", () => {
    expect(parseCondition("turn:ai")).toEqual({ kind: "turn", who: "ai" });
    expect(parseCondition("turn:person:work:e1")).toEqual({
      kind: "turn",
      who: "person",
      scope: { kind: "work", id: "e1" },
    });
    expect(parseCondition("state:spec:e1/s1=done")).toEqual({
      kind: "state",
      about: spec("e1", "s1"),
      state: "done",
    });
    for (const bad of [
      "",
      "turn",
      "turn:robot",
      "nope:x",
      "state:work:e1=flying",
      "holds",
      "no-open-blocking:xyz",
    ])
      expect(() => parseCondition(bad)).toThrow();
  });

  it("turn and no-open-blocking follow the open blocking messages", () => {
    const events = [question("q", work("e1")), question("n", work("e2"), { blocking: false })];
    expect(check("turn:person", events)).toBe(true);
    expect(check("turn:ai", events)).toBe(false);
    expect(check("no-open-blocking:work:e1", events)).toBe(false);
    expect(check("no-open-blocking:work:e2", events)).toBe(true);
    expect(check("turn:ai:work:e2", events)).toBe(true);
    expect(check("no-open-blocking", [...events, choice("q", "a")])).toBe(true);
  });

  it("closed holds once a message is answered", () => {
    const q = question("q", project);
    expect(check("closed:q", [q])).toBe(false);
    expect(check("closed:q", [q, choice("q", "a")])).toBe(true);
  });

  it("holds and free follow the lock queue", () => {
    const request = (id: string) =>
      ev("lock.requested", project, { id, resource: "e2e" }, person(id));
    expect(check("free:e2e", [])).toBe(true);
    expect(check("holds:a", [request("a"), request("b")])).toBe(true);
    expect(check("holds:b", [request("a"), request("b")])).toBe(false);
    expect(check("free:e2e", [request("a")])).toBe(false);
    const released = ev("lock.released", project, { request: "a" }, person("a"));
    expect(check("holds:b", [request("a"), request("b"), released])).toBe(true);
    expect(check("holds:a", [request("a"), released])).toBe(false);
  });

  it("state reads a work, a spec, or a case", () => {
    const events = [createEpic("e1"), openChange("p", work("e1"), "G1"), merged("p", work("e1"))];
    expect(check("state:work:e1=running", events)).toBe(true);
    expect(check("state:work:e1=done", events)).toBe(false);
    expect(check("state:work:missing=running", events)).toBe(false);
    expect(
      check("state:spec:e1/s1=running", [
        ...events,
        ev("phase.started", spec("e1", "s1"), { phase: "a", session: "s" }),
      ]),
    ).toBe(true);
  });
});

describe("waitUntil", () => {
  /** A log that shows one more event at each reading. */
  function drip(events: Event[]): { log: Log; reads: () => number } {
    let n = 0;
    return {
      reads: () => n,
      log: {
        append: async () => ({ commit: "x" }),
        read: async (since) => {
          n += 1;
          const shown = events.slice(0, n).map((event, i) => ({ commit: `c${i}`, event }));
          const from = since === undefined ? 0 : Number(since.slice(1)) + 1;
          return {
            events: shown.slice(from),
            tip: shown.length ? `c${shown.length - 1}` : undefined,
            skipped: [],
          };
        },
      },
    };
  }

  const waits = (clock: { t: number }) => ({
    trusted: () => true,
    intervalMs: 1000,
    now: () => clock.t,
    sleep: async (ms: number) => {
      clock.t += ms;
    },
  });

  it("re-reads, taking only what is new, until the condition holds", async () => {
    const { log, reads } = drip([
      question("q", project),
      ev("words.received", project, { id: "w", text: "x" }, person("a")),
      choice("q", "a"),
    ]);
    const clock = { t: 0 };
    const r = await waitUntil(log, parseCondition("closed:q"), waits(clock));
    expect(r.held).toBe(true);
    expect(reads()).toBe(3);
    expect(r.events).toHaveLength(3);
    expect(clock.t).toBe(2000);
  });

  it("gives up at the timeout", async () => {
    const { log } = drip([question("q", project)]);
    const clock = { t: 0 };
    const r = await waitUntil(log, parseCondition("closed:q"), {
      ...waits(clock),
      timeoutMs: 3500,
    });
    expect(r.held).toBe(false);
    expect(clock.t).toBe(3500);
  });

  it("waits longer between readings that find nothing, up to a limit, and starts over on news", async () => {
    const { log } = drip([question("q", project)]);
    const clock = { t: 0 };
    const gaps: number[] = [];
    const r = await waitUntil(log, parseCondition("closed:q"), {
      ...waits(clock),
      intervalMs: 1000,
      maxIntervalMs: 3000,
      timeoutMs: 12000,
      sleep: async (ms: number) => {
        gaps.push(ms);
        clock.t += ms;
      },
    });
    expect(r.held).toBe(false);
    // the first reading brought the question in (news): 1000; then nothing: 1500, 2250, 3000, 3000...
    expect(gaps.slice(0, 5)).toEqual([1000, 1500, 2250, 3000, 3000]);
  });

  it("bears failed readings for the given time before it gives up", async () => {
    const clock = { t: 0 };
    const log: Log = {
      append: async () => ({ commit: "x" }),
      read: async () => {
        throw new Error("network");
      },
    };
    await expect(
      waitUntil(log, parseCondition("closed:q"), { ...waits(clock), bearFailuresMs: 60000 }),
    ).rejects.toThrow("network");
    expect(clock.t).toBeGreaterThanOrEqual(60000);
  });

  it("holds at once when it already does", async () => {
    const { log, reads } = drip([]);
    const r = await waitUntil(log, parseCondition("free:e2e"), waits({ t: 0 }));
    expect(r.held).toBe(true);
    expect(reads()).toBe(1);
  });
});

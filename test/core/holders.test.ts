import { describe, expect, it } from "vitest";
import type { Ctx } from "../../src/core/ctx.js";
import { derive } from "../../src/core/derive.js";
import { type Event, EventSchema, type LoggedEvent } from "../../src/core/events.js";
import {
  type Processes,
  provablyGone,
  reconcileHolder,
  STALE_AFTER_MS,
  sessionProcess,
} from "../../src/core/holders.js";
import { ai, choice, ev, person, spec } from "./builders.js";

/** A fake machine: a process tree (child -> parent) and the processes that are alive. */
function machine(opts: {
  host?: string;
  pid?: number;
  parents?: Record<number, number | undefined>;
  alive?: Record<number, boolean | undefined>;
}): Processes {
  return {
    host: () => opts.host ?? "h1",
    pid: () => opts.pid ?? 100,
    parentOf: (pid) => opts.parents?.[pid],
    alive: (pid) => opts.alive?.[pid],
  };
}

const about = spec("e1", "s1");
const resource = "run:e1/s1";

const request = (
  id: string,
  session: string,
  extra: Record<string, unknown> = {},
  res = resource,
) =>
  ev(
    "lock.requested",
    about,
    { id, resource: res, ...extra },
    { kind: "ai", session, cli: "0.0.0" },
  );
const world = (...events: Event[]) => derive(events, { trusted: () => true });

describe("which process owns a session", () => {
  it("is the topmost ancestor that is not pid 1", () => {
    const p = machine({ pid: 100, parents: { 100: 90, 90: 50, 50: 1 } });
    expect(sessionProcess(p)).toBe(50);
  });

  it("is nothing when the chain cannot be followed to its top, or has no owner above the CLI", () => {
    expect(sessionProcess(machine({ pid: 100, parents: { 100: 90 } }))).toBeUndefined();
    expect(sessionProcess(machine({ pid: 100, parents: { 100: 1 } }))).toBeUndefined();
    expect(sessionProcess(machine({ pid: 100, parents: {} }))).toBeUndefined();
    // a loop is not a top
    expect(sessionProcess(machine({ pid: 100, parents: { 100: 90, 90: 100 } }))).toBeUndefined();
  });
});

describe("a holder is provably gone", () => {
  const held = (extra: Record<string, unknown>) => {
    const r = world(request("r1", "s1", extra)).requests.r1;
    if (!r) throw new Error("fixture");
    return r;
  };
  const here = { host: "h1", process: { pid: 50 } };

  it("only on the same machine, when the recorded process is gone", () => {
    expect(provablyGone(held(here), machine({ alive: { 50: false } }))).toBe(true);
  });

  it("never when the process is alive, cannot be checked, or the machine or the record is unknown", () => {
    expect(provablyGone(held(here), machine({ alive: { 50: true } }))).toBe(false);
    expect(provablyGone(held(here), machine({ alive: { 50: undefined } }))).toBe(false);
    expect(provablyGone(held(here), machine({ host: "h2", alive: { 50: false } }))).toBe(false);
    expect(provablyGone(held({ host: "h1" }), machine({ alive: { 50: false } }))).toBe(false);
    expect(provablyGone(held({ process: { pid: 50 } }), machine({ alive: { 50: false } }))).toBe(
      false,
    );
    expect(provablyGone(held({}), machine({ alive: { 50: false } }))).toBe(false);
  });
});

describe("old requests still validate", () => {
  it("a request without host and process is an event", () => {
    expect(() => EventSchema.parse(request("r1", "s1"))).not.toThrow();
    expect(() =>
      EventSchema.parse(request("r1", "s1", { host: "h1", process: { pid: 50 } })),
    ).not.toThrow();
  });
});

/** A context that only appends to a list and tells the time. */
function fake(session: string, now: Date, processes: Processes) {
  const appended: Event[] = [];
  const ctx = {
    io: { now: () => now, processes },
    session,
    by: { kind: "ai", session, cli: "0.0.0" },
    log: {
      append: async (e: Event) => {
        appended.push(e);
        return "c";
      },
    },
  } as unknown as Ctx;
  return { ctx, appended };
}
const logged = (events: Event[]): LoggedEvent[] =>
  events.map((event, i) => ({ commit: `c${i}`, event }));
const waiter = { request: "r2", about, resource };

describe("a waiter looks at its holder", () => {
  it("frees a holder that is provably gone, with the reason recorded", async () => {
    const events = [request("r1", "s1", { host: "h1", process: { pid: 50 } }), request("r2", "s2")];
    const { ctx, appended } = fake("s2", new Date(), machine({ alive: { 50: false } }));
    const wrote = await reconcileHolder(ctx, waiter, world(...events), logged(events));
    expect(wrote).toBe(true);
    expect(appended).toHaveLength(1);
    expect(appended[0]).toMatchObject({
      kind: "lock.released",
      request: "r1",
      about,
      by: { kind: "ai", session: "s2" },
    });
    expect(JSON.stringify(appended[0])).toMatch(/process 50 on h1 is gone/);
  });

  it("does nothing about a holder that is alive and recent, or when it is the holder itself", async () => {
    const events = [request("r1", "s1", { host: "h1", process: { pid: 50 } }), request("r2", "s2")];
    const soon = new Date(Date.parse(events[1]?.at ?? "") + 1000);
    const live = fake("s2", soon, machine({ alive: { 50: true } }));
    expect(await reconcileHolder(live.ctx, waiter, world(...events), logged(events))).toBe(false);
    expect(live.appended).toEqual([]);
    const own = fake("s1", soon, machine({ alive: { 50: false } }));
    expect(
      await reconcileHolder(
        own.ctx,
        { request: "r1", about, resource },
        world(...events),
        logged(events),
      ),
    ).toBe(false);
  });

  it("never judges a catalog, which is held across its gate", async () => {
    const res = "catalog:api";
    const events = [
      request("r1", "s1", { host: "h1", process: { pid: 50 } }, res),
      request("r2", "s2", {}, res),
    ];
    const f = fake(
      "s2",
      new Date(Date.now() + 10 * STALE_AFTER_MS),
      machine({ alive: { 50: false } }),
    );
    expect(
      await reconcileHolder(
        f.ctx,
        { request: "r2", about, resource: res },
        world(...events),
        logged(events),
      ),
    ).toBe(false);
    expect(f.appended).toEqual([]);
  });

  describe("a holder that is only stale", () => {
    const events = [request("r1", "s1"), request("r2", "s2")];
    const late = () => new Date(Date.parse(events[0]?.at ?? "") + STALE_AFTER_MS + 1000);

    it("opens one blocking question to anyone trusted, with the evidence and the options", async () => {
      const f = fake("s2", late(), machine({}));
      expect(await reconcileHolder(f.ctx, waiter, world(...events), logged(events))).toBe(true);
      expect(f.appended).toHaveLength(1);
      const q = f.appended[0];
      expect(q).toMatchObject({
        kind: "message.opened",
        messageKind: "question",
        blocking: true,
        about,
        options: [{ key: "release" }, { key: "wait" }],
        recommendation: "release",
        releases: "r1",
      });
      expect(q).not.toHaveProperty("addressee");
      expect(JSON.stringify(q)).toMatch(/held by s1/);
      expect(JSON.stringify(q)).toMatch(/since 2026-/);
    });

    it("is not opened again while it is open, nor on every poll", async () => {
      const f = fake("s2", late(), machine({}));
      await reconcileHolder(f.ctx, waiter, world(...events), logged(events));
      const asked = [...events, ...f.appended];
      const again = fake("s2", late(), machine({}));
      expect(await reconcileHolder(again.ctx, waiter, world(...asked), logged(asked))).toBe(false);
      expect(again.appended).toEqual([]);
    });

    it("is not cleared by the holder being merely waited on: `wait` closes it, and it comes back after another interval", async () => {
      const first = fake("s2", late(), machine({}));
      await reconcileHolder(first.ctx, waiter, world(...events), logged(events));
      const q = first.appended[0];
      if (q?.kind !== "message.opened") throw new Error("fixture");
      const answered = ev(
        "choice.made",
        about,
        { message: q.id, option: "wait", why: "a long phase" },
        person("alice"),
      );
      const all = [...events, q, answered];
      expect(world(...all).open).toEqual([]);
      expect(world(...all).locks[resource]?.holder.id).toBe("r1");
      // Right after the answer: quiet.
      const soon = fake("s2", new Date(Date.parse(answered.at) + 1000), machine({}));
      expect(await reconcileHolder(soon.ctx, waiter, world(...all), logged(all))).toBe(false);
      // After another long interval: asked again, as a new message.
      const later = fake(
        "s2",
        new Date(Date.parse(answered.at) + STALE_AFTER_MS + 1000),
        machine({}),
      );
      expect(await reconcileHolder(later.ctx, waiter, world(...all), logged(all))).toBe(true);
      expect(later.appended[0]).toMatchObject({ kind: "message.opened", id: `stale-r1-2` });
    });

    it("counts the holder's own later events as life: not stale", async () => {
      const busy = [...events, ev("phase.started", about, { phase: "note", session: "s1" }, ai)];
      const f = fake("s2", new Date(Date.parse(busy[2]?.at ?? "") + 1000), machine({}));
      // ai is session s1: its event is the holder's
      expect(await reconcileHolder(f.ctx, waiter, world(...busy), logged(busy))).toBe(false);
    });
  });
});

describe("a person's choice on the question about a stale holder", () => {
  const events = [
    request("r1", "s1"),
    request("r2", "s2"),
    ev("message.opened", about, {
      id: "stale-r1-1",
      messageKind: "question",
      text: "release?",
      blocking: true,
      options: [{ key: "release" }, { key: "wait" }],
      recommendation: "release",
      releases: "r1",
    }),
  ];

  it("`release` frees the holder, with the person and the reason recorded, and the waiter holds", () => {
    const d = world(
      ...events,
      choice("stale-r1-1", "release", "alice", "the session is gone", about),
    );
    expect(d.requests.r1?.released).toMatchObject({
      by: { kind: "person", id: "alice" },
      reason: "chose release: the session is gone",
    });
    expect(d.locks[resource]?.holder.id).toBe("r2");
    expect(d.open).toEqual([]);
  });

  it("`release` needs no reason (it is the recommendation), `wait` does (it departs from it)", () => {
    expect(
      world(...events, choice("stale-r1-1", "release", "alice", undefined, about)).locks[resource]
        ?.holder.id,
    ).toBe("r2");
    const departs = world(...events, choice("stale-r1-1", "wait", "alice", undefined, about));
    expect(departs.rejected.map((r) => r.reason)).toEqual([
      "departing from the recommendation takes a reason",
    ]);
    const waits = world(
      ...events,
      choice("stale-r1-1", "wait", "alice", "it is a long phase", about),
    );
    expect(waits.locks[resource]?.holder.id).toBe("r1");
  });

  it("an untrusted person's choice frees nothing", () => {
    const d = derive([...events, choice("stale-r1-1", "release", "mallory", undefined, about)], {
      trusted: (p) => p === "alice",
    });
    expect(d.locks[resource]?.holder.id).toBe("r1");
    expect(d.rejected.map((r) => r.reason)).toEqual(["the author is not trusted"]);
  });
});

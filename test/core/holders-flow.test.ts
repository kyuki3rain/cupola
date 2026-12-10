import { describe, expect, it } from "vitest";
import type { Processes } from "../../src/core/holders.js";
import { STALE_AFTER_MS } from "../../src/core/holders.js";
import { cupola, merge, world } from "./world.js";

const T = "csv-export/api";
const RIGHT = "run:csv-export/api";

/** A machine where the CLI runs under process 50 (owner of the session), itself under launchd. */
const machine = (alive: boolean, host = "h1"): Processes => ({
  host: () => host,
  pid: () => 100,
  parentOf: (pid) => ({ 100: 90, 90: 50, 50: 1 })[pid],
  alive: () => alive,
});

/** A clock that moves a second at each look, starting `ahead` from now. */
const clock = (ahead: number) => {
  let t = Date.now() + ahead;
  return () => {
    t += 1000;
    return new Date(t);
  };
};

async function started() {
  const w = world();
  await cupola(w, ["epic", "new", "csv-export", "--file", w.epicFile]);
  merge(w, "epic/csv-export", "squash");
  await cupola(w, ["sync"]);
  return w;
}

describe("a run that waits behind a holder", () => {
  it("frees a holder whose process is provably gone, and goes on", async () => {
    const w = await started();
    const first = await cupola(w, ["run", "next", T, "--session", "s1"], {
      io: { processes: machine(true) },
    });
    expect(first.json.phase).toBe("note");
    const held = (await cupola(w, ["status"])).json.locks[RIGHT].holder;
    expect(held).toMatchObject({ host: "h1", process: { pid: 50 } });

    // The next session finds the owner of s1's session gone.
    const second = await cupola(w, ["run", "next", T, "--session", "s2", "--timeout", "5"], {
      io: { processes: machine(false) },
    });
    expect(second.json).toMatchObject({ kind: "phase", phase: "note" });
    const st = await cupola(w, ["status"]);
    expect(st.json.locks[RIGHT].holder.by.session).toBe("s2");
    expect(st.json.requests[held.id].released.reason).toMatch(/process 50 on h1 is gone/);
    expect(st.json.requests[held.id].released.by).toMatchObject({ kind: "ai", session: "s2" });
  }, 60_000);

  it("never frees a holder it cannot prove gone: another machine, or a process that is alive", async () => {
    const w = await started();
    await cupola(w, ["run", "next", T, "--session", "s1"], { io: { processes: machine(true) } });
    for (const processes of [machine(false, "h2"), machine(true)]) {
      const r = await cupola(w, ["run", "next", T, "--session", "s2", "--timeout", "1"], {
        io: { processes },
      });
      expect(r.json).toMatchObject({ kind: "waiting", reason: "lock", holder: "s1" });
    }
    expect((await cupola(w, ["status"])).json.locks[RIGHT].holder.by.session).toBe("s1");
  }, 60_000);

  it("asks a person about a stale holder, once, and a person's `release` frees it", async () => {
    const w = await started();
    // s1 recorded nothing about where it runs.
    await cupola(w, ["run", "next", T, "--session", "s1"]);
    const late = { now: clock(STALE_AFTER_MS + 60_000) };

    const second = await cupola(w, ["run", "next", T, "--session", "s2", "--timeout", "3"], {
      io: late,
    });
    expect(second.json).toMatchObject({ kind: "waiting", reason: "lock", holder: "s1" });
    let st = await cupola(w, ["status"]);
    const asked = st.json.open.filter((m: { id: string }) => m.id.startsWith("stale-"));
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({
      blocking: true,
      messageKind: "question",
      recommendation: "release",
      options: [{ key: "release" }, { key: "wait" }],
    });
    expect(asked[0].text).toMatch(/held by s1/);
    // The release is only a person's choice.
    expect(st.json.locks[RIGHT].holder.by.session).toBe("s1");

    // Another look, some time later: the question is the same one, not another.
    await cupola(w, ["run", "next", T, "--session", "s2", "--timeout", "3"], { io: late });
    st = await cupola(w, ["status"]);
    expect(st.json.open.filter((m: { id: string }) => m.id.startsWith("stale-"))).toHaveLength(1);

    const chosen = await cupola(w, ["choose", asked[0].id, "release", "--by", "alice"]);
    expect(chosen.code).toBe(0);
    st = await cupola(w, ["status"]);
    const first = Object.values(st.json.requests).find(
      (r) => (r as { by: { session?: string } }).by.session === "s1",
    ) as { released: { by: unknown; reason: string } };
    expect(first.released).toMatchObject({ by: { kind: "person", id: "alice" } });
    expect(first.released.reason).toMatch(/chose release/);
    const third = await cupola(w, ["run", "next", T, "--session", "s2", "--timeout", "3"], {
      io: late,
    });
    expect(third.json).toMatchObject({ kind: "phase", phase: "note" });
  }, 120_000);
});

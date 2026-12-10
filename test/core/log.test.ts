import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { type BranchStore, branchStore } from "../../src/branch-store.js";
import { LOG_BRANCH, openLog } from "../../src/core/log.js";
import { forgetRemotes } from "../../src/git.js";
import { ev, person, project } from "./builders.js";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

/** A bare origin and a clone of it; each clone is one writer (a session on some machine). */
function origin(): { remote: string; clone: () => string } {
  const base = mkdtempSync(join(tmpdir(), "cupola-log-"));
  const remote = join(base, "origin.git");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
  let n = 0;
  return {
    remote,
    clone() {
      const dir = join(base, `clone-${n++}`);
      execFileSync("git", ["clone", "-q", remote, dir], { stdio: "ignore" });
      git(dir, "config", "user.email", "t@example.test");
      git(dir, "config", "user.name", "t");
      return dir;
    },
  };
}

const message = (id: string) =>
  ev("message.opened", project, {
    id,
    messageKind: "question",
    text: id,
    blocking: false,
    options: [{ key: "a" }],
  });

const ids = (events: { event: { kind: string } }[]) =>
  events.map((e) => (e.event as unknown as { id: string }).id);

beforeEach(() => forgetRemotes());

describe("the log on a bare origin", () => {
  it("is empty before the first event, then returns events in commit order with their commits", async () => {
    const { clone } = origin();
    const log = openLog(clone());
    expect((await log.read()).events).toEqual([]);
    const a = await log.append(message("a"));
    const b = await log.append(message("b"));
    const c = await log.append(message("c"));
    const read = await log.read();
    expect(ids(read.events)).toEqual(["a", "b", "c"]);
    expect(read.events.map((e) => e.commit)).toEqual([a.commit, b.commit, c.commit]);
    expect(read.tip).toBe(c.commit);
  });

  it("writes one file per event on the log branch and nothing else", async () => {
    const { remote, clone } = origin();
    const log = openLog(clone());
    await log.append(message("a"));
    await log.append(message("b"));
    const files = git(remote, "ls-tree", "-r", "--name-only", LOG_BRANCH).split("\n");
    expect(files).toHaveLength(2);
    for (const f of files) expect(f).toMatch(/^events\/\d{8}\/\d{8}T\d+Z-[0-9a-f]{12}\.json$/);
    expect(git(remote, "rev-list", "--count", LOG_BRANCH)).toBe("2");
  });

  it("reads only what is newer than a commit", async () => {
    const { clone } = origin();
    const log = openLog(clone());
    const a = await log.append(message("a"));
    await log.append(message("b"));
    await log.append(message("c"));
    const since = await log.read(a.commit);
    expect(ids(since.events)).toEqual(["b", "c"]);
    expect((await log.read(since.tip)).events).toEqual([]);
  });

  it("takes in what other writers pushed, and orders it by commit, not by file name or time", async () => {
    const { clone } = origin();
    const one = openLog(clone());
    const two = openLog(clone());
    // Written later but with an earlier time: the order is still the commits'.
    const late = message("late");
    const early = { ...message("early"), at: "2020-01-01T00:00:00.000Z" };
    await one.append(late);
    await two.append(early);
    await one.append(message("last"));
    expect(ids((await two.read()).events)).toEqual(["late", "early", "last"]);
    expect(ids((await one.read()).events)).toEqual(["late", "early", "last"]);
  });

  it("lands two simultaneous appends, both", async () => {
    const { clone } = origin();
    const writers = [openLog(clone()), openLog(clone())];
    await Promise.all(writers.map((w, i) => w.append(message(`m${i}`))));
    const read = await writers[0]?.read();
    expect(ids(read?.events ?? []).sort()).toEqual(["m0", "m1"]);
  }, 30_000);

  it("lands many writers' appends at once, each exactly once", async () => {
    const { clone } = origin();
    const writers = Array.from({ length: 4 }, () => openLog(clone()));
    await Promise.all(
      writers.flatMap((w, i) => [0, 1].map((j) => w.append(message(`w${i}-${j}`)))),
    );
    const read = await writers[0]?.read();
    expect(ids(read?.events ?? [])).toHaveLength(8);
    expect(new Set(ids(read?.events ?? [])).size).toBe(8);
  }, 60_000);

  it("retries past more than three lost races, until it is pushed", async () => {
    const { clone } = origin();
    const mine = clone();
    const rival = openLog(clone());
    const store = branchStore(mine, LOG_BRANCH, "refs/cupola/log-tip");
    let lost = 0;
    // Each time our write has read the tip, a rival pushes first: our push is then a race lost.
    const racing: BranchStore = {
      ...store,
      write: (change, text, retry) =>
        store.write(
          async (parent, retried) => {
            if (lost < 5) await rival.append(message(`rival${lost++}`));
            return change(parent, retried);
          },
          text,
          retry,
        ),
    };
    const slept: number[] = [];
    const log = openLog(mine, racing);
    await log.append(message("mine"), {
      attempts: 50,
      delayMs: (n) => n + 1,
      sleep: async (ms) => {
        slept.push(ms);
      },
    });
    expect(lost).toBe(5);
    expect(slept).toEqual([1, 2, 3, 4, 5]);
    const read = await log.read();
    expect(ids(read.events)).toEqual(["rival0", "rival1", "rival2", "rival3", "rival4", "mine"]);
  });

  it("reports when it cannot push within its tries", async () => {
    const { clone } = origin();
    const mine = clone();
    const rival = openLog(clone());
    const store = branchStore(mine, LOG_BRANCH, "refs/cupola/log-tip");
    let n = 0;
    const racing: BranchStore = {
      ...store,
      write: (change, text, retry) =>
        store.write(
          async (parent, retried) => {
            await rival.append(message(`rival${n++}`));
            return change(parent, retried);
          },
          text,
          retry,
        ),
    };
    await expect(
      openLog(mine, racing).append(message("mine"), { attempts: 4, sleep: async () => {} }),
    ).rejects.toThrow(/could not push cupola\/log to origin/);
    expect(n).toBe(4);
  });

  it("does not retry what is not a race", async () => {
    const mine = mkdtempSync(join(tmpdir(), "cupola-log-"));
    execFileSync("git", ["init", "-q", mine]);
    git(mine, "config", "remote.origin.url", join(mine, "missing.git"));
    await expect(openLog(mine).append(message("a"))).rejects.toThrow(/cannot reach origin/);
  });

  it("refuses to push what is not a valid event", async () => {
    const { remote, clone } = origin();
    const bad = { ...message("a"), method: 0 };
    await expect(openLog(clone()).append(bad)).rejects.toThrow();
    expect(() => git(remote, "rev-parse", LOG_BRANCH)).toThrow();
  });

  it("skips a file that is not an event and reports it", async () => {
    const { remote, clone } = origin();
    const dir = clone();
    const log = openLog(dir);
    await log.append(message("a"));
    // Someone's stray file on the branch.
    const store = branchStore(dir, LOG_BRANCH, "refs/cupola/log-tip");
    await store.write(
      async () => ({ path: "events/20260101/stray.json", text: '{"hello":1}\n' }),
      "stray",
    );
    await log.append(message("b"));
    const read = await log.read();
    expect(ids(read.events)).toEqual(["a", "b"]);
    expect(read.skipped.map((s) => s.path)).toEqual(["events/20260101/stray.json"]);
    expect(git(remote, "rev-list", "--count", LOG_BRANCH)).toBe("3");
  });

  it("carries the author of each event", async () => {
    const { clone } = origin();
    const log = openLog(clone());
    await log.append(ev("choice.made", project, { message: "m", option: "a" }, person("alice")));
    expect((await log.read()).events[0]?.event.by).toEqual({ kind: "person", id: "alice" });
  });
});

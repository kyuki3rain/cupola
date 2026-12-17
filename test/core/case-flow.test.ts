import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { openLog } from "../../src/core/log.js";
import { forgetRemotes } from "../../src/git.js";
import type { Io } from "../../src/io.js";
import { main } from "../../src/main.js";
import { filesTracker } from "../../src/tracker/files.js";
import type { CaseDoc, CaseSummary, Tracker } from "../../src/tracker/tracker.js";
import { cupola, type World, world } from "./world.js";

/**
 * A case from its need to its judgment on a bare origin, with the files tracker in the hub:
 * opened by the AI, served by works, judged by a person. The works are made with events, not
 * run: what is tested is the case.
 */

beforeEach(() => forgetRemotes());

const CASE = `---
kind: case
method: 1
id: lists-cannot-be-shared
title: "I can't share my list"
---

## Need

Ana wants Sam to see her list.

## Solved when

- C1 Sam sees the list once Ana shares it
`;

function caseFile(w: World, text = CASE): string {
  const file = join(w.base, "case.md");
  writeFileSync(file, text);
  return file;
}

const operation = (id: string) => ({
  kind: "work.created",
  about: { kind: "work", id },
  work: id,
  workKind: "operation",
  component: "api",
  from: "test",
  cases: ["lists-cannot-be-shared"],
});
const lastStep = (id: string) => ({
  kind: "step.recorded",
  about: { kind: "work", id },
  step: "P1",
  result: "ok",
  checks: ["Sam sees the list"],
  last: true,
});

async function caseStatus(w: World) {
  const st = await cupola(w, ["status"]);
  return st.json.caseSteps.find((s: { case: string }) => s.case === "lists-cannot-be-shared");
}

describe("a case in the files tracker", () => {
  it("is opened by the AI, served, judged by a person, and closed in the tracker", async () => {
    const w = world();
    const file = caseFile(w);
    const opened = await cupola(w, ["case", "new", "--file", file, "--from", "seen in a review"]);
    expect(opened.code, opened.err).toBe(0);
    expect(opened.json.criteria.map((c: { id: string }) => c.id)).toEqual(["C1"]);
    // Origin: the AI, and where it came from.
    const first = (await openLog(w.hub).read()).events[0]?.event;
    expect(first).toMatchObject({
      kind: "case.opened",
      by: { kind: "ai" },
      from: "seen in a review",
      tracker: { adapter: "files" },
    });
    // Filed by the AI, it is in the backlog: nobody decided it is to be worked on.
    expect(await caseStatus(w)).toMatchObject({ phase: "backlog", who: "none" });
    expect((await cupola(w, ["case", "new", "--file", file])).out).toMatch(/open already/);

    // An open case with no work is a state with a next step; work that is running is not a turn.
    expect((await cupola(w, ["append"], { stdin: operation("op1") })).code).toBe(0);
    expect(await caseStatus(w)).toMatchObject({ phase: "in-progress", who: "none" });
    const early = await cupola(w, ["case", "show", "lists-cannot-be-shared"]);
    expect(early.json).toMatchObject({ awaitingResolution: false, works: [{ id: "op1" }] });

    // Every work ended: awaiting resolution, and the next step is the skill.
    expect((await cupola(w, ["append"], { stdin: lastStep("op1") })).code).toBe(0);
    expect(await caseStatus(w)).toMatchObject({
      phase: "awaiting-resolution",
      skill: "cupola-resolve lists-cannot-be-shared",
    });
    const shown = await cupola(w, ["case", "show", "lists-cannot-be-shared"]);
    expect(shown.json.criteria).toEqual([
      { id: "C1", text: "Sam sees the list once Ana shares it" },
    ]);
    expect(shown.json.works[0]).toMatchObject({ id: "op1", state: "done", from: "test" });
    expect(shown.json.works[0].evidence).toEqual(["step P1 ok [Sam sees the list]"]);
    const text = await main(["case", "show", "lists-cannot-be-shared"], {
      out: () => {},
      err: () => {},
      cwd: w.hub,
      env: {},
    });
    expect(text).toBe(0);

    // The judgment is a person's: the AI is refused, and so is a person who is not trusted.
    const trusted = { env: { CUPOLA_TRUSTED: "alice" } };
    const ai = await cupola(
      w,
      ["case", "resolve", "lists-cannot-be-shared", "--resolved"],
      trusted,
    );
    expect(ai.out).toMatch(/--by/);
    const stranger = await cupola(
      w,
      ["case", "resolve", "lists-cannot-be-shared", "--resolved", "--by", "mallory"],
      trusted,
    );
    expect(stranger.code).toBe(1);
    expect(stranger.out).toMatch(/trusted/);
    expect(
      (
        await cupola(
          w,
          ["case", "resolve", "lists-cannot-be-shared", "--not-solved", "--by", "alice"],
          trusted,
        )
      ).out,
    ).toMatch(/--why/);

    // Not solved yet: the case stays open, and the reason is in the tracker's log.
    const notYet = await cupola(
      w,
      [
        "case",
        "resolve",
        "lists-cannot-be-shared",
        "--not-solved",
        "--by",
        "alice",
        "--why",
        "Sam still cannot edit",
      ],
      trusted,
    );
    expect(notYet.code, notYet.err).toBe(0);
    expect(notYet.json.state).toBe("open");
    // Still needed: it is ready, for new work.
    expect(await caseStatus(w)).toMatchObject({ phase: "ready", who: "ai" });
    const tracker = filesTracker(w.hub);
    expect((await tracker.show("lists-cannot-be-shared"))?.text).toMatch(
      /not solved yet: Sam still cannot edit/,
    );
    expect((await tracker.show("lists-cannot-be-shared"))?.open).toBe(true);

    // More work, then met.
    expect((await cupola(w, ["append"], { stdin: operation("op2") })).code).toBe(0);
    expect((await cupola(w, ["append"], { stdin: lastStep("op2") })).code).toBe(0);
    expect(await caseStatus(w)).toMatchObject({ phase: "awaiting-resolution" });
    const met = await cupola(
      w,
      ["case", "resolve", "lists-cannot-be-shared", "--resolved", "--by", "alice"],
      trusted,
    );
    expect(met.code, met.err).toBe(0);
    expect(met.json).toMatchObject({ outcome: "met", state: "resolved" });
    expect((await tracker.show("lists-cannot-be-shared"))?.open).toBe(false);
    expect(await caseStatus(w)).toMatchObject({ phase: "resolved" });
    const again = await cupola(
      w,
      ["case", "resolve", "lists-cannot-be-shared", "--withdrawn", "--by", "alice", "--why", "x"],
      trusted,
    );
    expect(again.out).toMatch(/resolved already/);
    const list = await cupola(w, ["case", "list"]);
    expect(list.json.cases).toMatchObject([
      { id: "lists-cannot-be-shared", state: "resolved", title: "I can't share my list" },
    ]);
  }, 30_000);

  it("is linked to a work later, and unlinked", async () => {
    const w = world();
    await cupola(w, ["case", "new", "--file", caseFile(w), "--by", "alice"]);
    const noCases = { ...operation("op1"), cases: [] };
    await cupola(w, ["append"], { stdin: noCases });
    expect(
      (await cupola(w, ["case", "link", "lists-cannot-be-shared", "op1", "--by", "alice"])).code,
    ).toBe(0);
    expect(await caseStatus(w)).toMatchObject({ phase: "in-progress" });
    expect((await cupola(w, ["case", "link", "lists-cannot-be-shared", "op1"])).out).toMatch(
      /already/,
    );
    expect((await cupola(w, ["case", "unlink", "lists-cannot-be-shared", "op1"])).code).toBe(0);
    // The person's asking made it ready: unlinked, it is ready again, not back in the backlog.
    expect(await caseStatus(w)).toMatchObject({ phase: "ready" });
    expect((await cupola(w, ["case", "link", "lists-cannot-be-shared", "nope"])).out).toMatch(
      /no work/,
    );
  }, 30_000);

  it("is served by an epic made for it", async () => {
    const w = world();
    await cupola(w, ["case", "new", "--file", caseFile(w)]);
    const refused = await cupola(w, [
      "epic",
      "new",
      "csv-export",
      "--file",
      w.epicFile,
      "--serves",
      "nope",
    ]);
    expect(refused.out).toMatch(/no case nope/);
    // The AI drafts epics only for a ready case.
    const backlog = await cupola(w, [
      "epic",
      "new",
      "csv-export",
      "--file",
      w.epicFile,
      "--serves",
      "lists-cannot-be-shared",
    ]);
    expect(backlog.code).toBe(1);
    expect(backlog.out).toMatch(/is in the backlog: a person marks it ready first/);
    expect((await cupola(w, ["status"])).json.works["csv-export"]).toBeUndefined();
    expect((await cupola(w, ["case", "ready", "lists-cannot-be-shared"])).out).toMatch(
      /--by <person>/,
    );
    const ready = await cupola(w, ["case", "ready", "lists-cannot-be-shared", "--by", "alice"]);
    expect(ready.code, ready.err).toBe(0);
    expect(await caseStatus(w)).toMatchObject({
      phase: "ready",
      who: "ai",
      skill: "cupola-epic lists-cannot-be-shared",
    });
    const made = await cupola(w, [
      "epic",
      "new",
      "csv-export",
      "--file",
      w.epicFile,
      "--serves",
      "lists-cannot-be-shared",
    ]);
    expect(made.code, made.err).toBe(0);
    expect(await caseStatus(w)).toMatchObject({
      phase: "in-progress",
      works: [{ id: "csv-export" }],
    });
    const status = await cupola(w, ["status", "work:csv-export"]);
    expect(status.json.caseSteps).toHaveLength(1);
  }, 30_000);

  it("is made ready by a person, taken back to the backlog, or filed ready by the person who asked", async () => {
    const w = world();
    await cupola(w, ["case", "new", "--file", caseFile(w)]);
    const trusted = { env: { CUPOLA_TRUSTED: "alice" } };
    const stranger = await cupola(
      w,
      ["case", "ready", "lists-cannot-be-shared", "--by", "mallory"],
      trusted,
    );
    expect(stranger.code).toBe(1);
    expect(stranger.out).toMatch(/trusted person/);
    await cupola(w, ["case", "ready", "lists-cannot-be-shared", "--by", "alice"], trusted);
    expect(await caseStatus(w)).toMatchObject({ phase: "ready" });
    await cupola(w, ["case", "unready", "lists-cannot-be-shared", "--by", "alice"], trusted);
    expect(await caseStatus(w)).toMatchObject({ phase: "backlog" });

    const other = join(w.base, "other.md");
    writeFileSync(other, CASE.replace("lists-cannot-be-shared", "lists-are-slow"));
    expect((await cupola(w, ["case", "new", "--file", other, "--ready"])).out).toMatch(
      /--ready takes --by/,
    );
    const filed = await cupola(w, ["case", "new", "--file", other, "--ready", "--by", "alice"]);
    expect(filed.code, filed.err).toBe(0);
    const st = await cupola(w, ["status"]);
    expect(
      st.json.caseSteps.find((c: { case: string }) => c.case === "lists-are-slow"),
    ).toMatchObject({ phase: "ready" });
  }, 30_000);
});

/** A tracker that is not the files one: a case is filed and closed through the seam only. */
function memoryTracker(): Tracker & { docs: Map<string, { text: string; open: boolean }> } {
  const docs = new Map<string, { text: string; open: boolean }>();
  const summary = (id: string): CaseSummary => ({
    id,
    title: id,
    url: `issue://${id}`,
    open: docs.get(id)?.open ?? false,
  });
  return {
    docs,
    list: async () => [...docs.keys()].map(summary),
    show: async (id): Promise<CaseDoc | undefined> =>
      docs.has(id) ? { ...summary(id), text: docs.get(id)?.text ?? "" } : undefined,
    file: async (text) => {
      const id = /^id: (.+)$/m.exec(text)?.[1] ?? "";
      docs.set(id, { text, open: true });
      return summary(id);
    },
    log: async (id, line) => {
      const d = docs.get(id);
      if (d) d.text += `- ${line}\n`;
    },
    close: async (id, line) => {
      const d = docs.get(id);
      if (!d?.open) return false;
      d.text += `- ${line}\n`;
      d.open = false;
      return true;
    },
  };
}

describe("a case in another tracker", () => {
  it("reaches the tracker only through the seam", async () => {
    const w = world();
    const tracker = memoryTracker();
    const run = async (argv: string[], stdin?: unknown) => {
      forgetRemotes();
      const out: string[] = [];
      const err: string[] = [];
      const io: Io = {
        out: (l) => out.push(l),
        err: (l) => err.push(l),
        cwd: w.hub,
        env: {},
        tracker: () => tracker,
        ...(stdin === undefined ? {} : { stdin: async () => JSON.stringify(stdin) }),
      };
      const code = await main([...argv, "--json"], io);
      return {
        code,
        json: out.length > 0 ? JSON.parse(out.join("\n")) : undefined,
        err: err.join("\n"),
      };
    };
    expect((await run(["case", "new", "--file", caseFile(w)])).code).toBe(0);
    expect(tracker.docs.get("lists-cannot-be-shared")?.open).toBe(true);
    await run(["append"], operation("op1"));
    await run(["append"], lastStep("op1"));
    const shown = await run(["case", "show", "lists-cannot-be-shared"]);
    expect(shown.json.phase).toBe("awaiting-resolution");
    expect(shown.json.url).toBe("issue://lists-cannot-be-shared");
    const done = await run([
      "case",
      "resolve",
      "lists-cannot-be-shared",
      "--withdrawn",
      "--by",
      "alice",
      "--why",
      "no longer needed",
    ]);
    expect(done.code, done.err).toBe(0);
    expect(tracker.docs.get("lists-cannot-be-shared")).toMatchObject({ open: false });
  });
});

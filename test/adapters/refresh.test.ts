import { describe, expect, it } from "vitest";
import type { Event } from "../../src/core/events.js";
import { sync } from "../../src/core/sync.js";
import {
  createEpic,
  ev,
  gateMessage,
  merged,
  openChange,
  person,
  spec,
  work,
} from "../core/builders.js";
import { rig } from "./rig.js";

/**
 * The pull request follows its gate: the description is refreshed when the gate is opened again or
 * the note changed, the pull request is a draft while the AI redoes the work, and the pull request
 * of a dropped spec is closed.
 */

const W = work("w");
const A = spec("w", "a");
type Rig = ReturnType<typeof rig>;
const said = (r: Rig, text: string, pr = 1) =>
  (r.forum.comments_.get(pr) ?? []).map((c) => c.body).filter((b) => b.includes(text));

/** A G2 change of spec a: every round is on the spec's own ref, so on the same pull request. */
const onBranch = (change: string) =>
  ev("change.opened", A, { change, repo: "r", ref: "spec/w/a", gate: "G2" });

/** An epic past G1 whose spec a is at its G2, its text pointing to a note. */
const atG2 = (): Event[] => [
  createEpic("w"),
  gateMessage("g1", W, "G1"),
  openChange("c1", W, "G1"),
  merged("c1", W),
  ev("message.opened", A, {
    id: "gate-w-a-g2-1",
    messageKind: "gate",
    text: "accept spec a of epic w: Title. To judge it, read how to try it in docs/epics/w/a/note.md",
    blocking: true,
    options: [{ key: "reject" }],
    gate: "G2",
  }),
  onBranch("ca1"),
];

const secondRound = (): Event[] => [
  ev(
    "choice.made",
    A,
    { message: "gate-w-a-g2-1", option: "reject", why: "the total is wrong" },
    person("alice"),
  ),
  ev("change.closed", A, { change: "ca1" }),
  ev("message.opened", A, {
    id: "gate-w-a-g2-2",
    messageKind: "gate",
    text: "accept spec a of epic w: Title (the second attempt). To judge it, read how to try it in docs/epics/w/a/note.md",
    blocking: true,
    options: [{ key: "reject" }],
    gate: "G2",
  }),
  onBranch("ca2"),
];

describe("the description of a pull request is refreshed (E2)", () => {
  it("when the gate is opened again on the same pull request, once", async () => {
    const r = rig(atG2());
    r.host.files.set("spec/w/a:docs/epics/w/a/note.md", "## How to try\n\nRun the old steps.\n");
    await sync(r.log, undefined, r.run);
    const pr = r.host.changes.get("spec/w/a");
    expect(pr?.title).toBe("G2 acceptance: w/a");
    expect(pr?.body).toContain("Run the old steps.");
    expect(r.host.updates).toEqual([]);

    for (const e of secondRound()) await r.log.append(e);
    r.host.files.set("spec/w/a:docs/epics/w/a/note.md", "## How to try\n\nRun the new steps.\n");
    await sync(r.log, undefined, r.run);
    expect(r.host.updates).toEqual([pr?.number]);
    expect(r.host.changes.get("spec/w/a")?.body).toContain("Run the new steps.");
    expect(r.host.changes.get("spec/w/a")?.body).toContain("the second attempt");
    expect(r.host.changes.get("spec/w/a")?.title).toBe("G2 acceptance: w/a (second attempt)");
    // Idempotent: what is already shown is not written again.
    await sync(r.log, undefined, r.run);
    await sync(r.log, undefined, r.run);
    expect(r.host.updates).toHaveLength(1);
  });

  it("when the note changed on the branch, though the gate did not", async () => {
    const r = rig(atG2());
    r.host.files.set("spec/w/a:docs/epics/w/a/note.md", "## How to try\n\nOne.\n");
    await sync(r.log, undefined, r.run);
    r.host.files.set("spec/w/a:docs/epics/w/a/note.md", "## How to try\n\nTwo.\n");
    await sync(r.log, undefined, r.run);
    expect(r.host.changes.get("spec/w/a")?.body).toContain("Two.");
    expect(r.host.updates).toHaveLength(1);
  });

  it("ignores line endings the host keeps, and a host that does not show the description", async () => {
    const r = rig(atG2());
    await sync(r.log, undefined, r.run);
    const pr = r.host.changes.get("spec/w/a");
    if (pr) pr.body = pr.body.replace(/\n/g, "\r\n");
    await sync(r.log, undefined, r.run);
    expect(r.host.updates).toEqual([]);
    if (pr) {
      pr.body = "something else";
      Reflect.deleteProperty(pr, "body");
    }
    await sync(r.log, undefined, r.run);
    expect(r.host.updates).toEqual([]);
  });
});

describe("a pull request is a draft while its work is redone (E3)", () => {
  const sentBack = () =>
    ev("phase.finished", A, {
      phase: "base",
      outcome: { kind: "redo", from: "verify" },
      note: "the base moved",
    });

  it("says why, and is ready again with a new note once the gate is open again", async () => {
    const r = rig(atG2());
    await sync(r.log, undefined, r.run);
    expect(r.host.changes.get("spec/w/a")?.draft).toBe(false);

    await r.log.append(sentBack());
    await sync(r.log, undefined, r.run);
    expect(r.host.changes.get("spec/w/a")?.draft).toBe(true);
    const notes = said(r, "The AI is updating this");
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain("the base moved / the work was sent back");
    expect(notes[0]).toContain("Nothing to do now.");
    await sync(r.log, undefined, r.run);
    expect(said(r, "The AI is updating this")).toHaveLength(1);

    for (const e of [
      ev("change.closed", A, { change: "ca1" }),
      ev("message.opened", A, {
        id: "gate-w-a-g2-2",
        messageKind: "gate",
        text: "accept spec a of epic w: Title (the second attempt)",
        blocking: true,
        options: [{ key: "reject" }],
        gate: "G2",
      }),
      onBranch("ca2"),
    ])
      await r.log.append(e);
    await sync(r.log, undefined, r.run);
    expect(r.host.changes.get("spec/w/a")?.draft).toBe(false);
    expect(said(r, "cupola:notice updating:")[0]).toContain("the AI has finished updating this");
  });

  it("holds after a No-Go as well, until the next round opens", async () => {
    const r = rig(atG2());
    await sync(r.log, undefined, r.run);
    await r.log.append(
      ev(
        "choice.made",
        A,
        { message: "gate-w-a-g2-1", option: "reject", why: "no" },
        person("alice"),
      ),
    );
    await sync(r.log, undefined, r.run);
    expect(r.host.changes.get("spec/w/a")?.draft).toBe(true);
  });
});

describe("a dropped spec's pull request is closed (E1)", () => {
  it("with a plain note, once", async () => {
    const r = rig([
      ...atG2(),
      ev("phase.started", spec("w", "b"), { phase: "note", session: "s" }),
    ]);
    await sync(r.log, undefined, r.run);
    expect(r.host.changes.get("spec/w/a")?.state).toBe("open");
    await r.log.append(ev("change.closed", A, { change: "ca1" }));
    await r.log.append(ev("spec.dropped", A, { reason: "rethought" }));
    await sync(r.log, undefined, r.run);
    expect(r.host.changes.get("spec/w/a")?.state).toBe("closed");
    expect(said(r, "no longer part of it")).toHaveLength(1);
    await sync(r.log, undefined, r.run);
    expect(said(r, "no longer part of it")).toHaveLength(1);
  });
});

import { describe, expect, it } from "vitest";
import { choicesOf, describeChange, visibleGateText } from "../../src/adapters/github.js";
import { textsOf } from "../../src/adapters/github-text.js";
import { sync } from "../../src/core/sync.js";
import { createEpic, ev, openChange, spec, work } from "../core/builders.js";
import { rig } from "./rig.js";

const W = work("w");
const A = spec("w", "a");

const HEAD = "Accept it by merging spec/w/a into main; or answer No-Go (reject) with the reason.";
const whole = (goal: string) =>
  `G2: accept spec a (api) of epic "Rename items". This spec delivers: ${goal}. It is the whole epic, so merging it is the release. To judge it, follow "How to try" in docs/epics/w/a/note.md (on the branch spec/w/a, which the pull request shows). ${HEAD}`;
const gate = (about: typeof A | typeof W, id: string, text: string, g: "G2" | "G3") =>
  ev("message.opened", about, {
    id,
    messageKind: "gate",
    text,
    blocking: true,
    options: [{ key: "reject" }],
    gate: g,
  });

describe("the pull request that is the whole epic's release (I6, I8, I9)", () => {
  const setup = async () => {
    const r = rig([
      createEpic("w"),
      gate(A, "g2", whole("Shoppers can rename an item"), "G2"),
      openChange("ca", A, "G2"),
    ]);
    r.host.files.set("#ca:docs/epics/w/a/note.md", "## How to try\n\n1. Rename it\n");
    await sync(r.log, undefined, r.run);
    return r.host.changes.get("#ca");
  };

  it("is titled and led as a release, with the branch to try and the mechanics in the footer", async () => {
    const pr = await setup();
    expect(pr?.title).toBe("Release: Rename items");
    expect(
      pr?.body?.startsWith(
        "**Merging this releases Rename items to `main` (what runs for users).**",
      ),
    ).toBe(true);
    expect(pr?.body).toContain(
      "To try it, use the branch `#ca` (check it out, or ask the AI to set it up).",
    );
    const [main, footer] = (pr?.body ?? "").split("<details>");
    expect(main).not.toContain("the next time the AI runs");
    expect(main).not.toContain("conflicts");
    expect(footer).toContain("the next time the AI runs");
    expect(footer).toContain("conflicts");
  });

  it("is in Japanese too", () => {
    const t = textsOf("ja");
    expect(t.prReleaseLead("X", "main")).toContain("リリース");
    expect(t.tryBranch("b")).toContain("`b`");
  });
});

describe("no visible gate text says a thing twice over (I7)", () => {
  it("never has a double period, in the description or in what is left of the gate's text", () => {
    const text = whole("Shoppers can rename an item");
    expect(visibleGateText(text, "docs/epics/w/a/note.md")).not.toContain("..");
    const { body } = describeChange(
      { gate: "G2", about: A, change: "ca", ref: "spec/w/a", status: "open" } as never,
      "main",
      { id: "gate-w-a-g2-1", text } as never,
      false,
      textsOf("en"),
      { howToTry: ["## How to try", "", "1. x docs/epics/w/a/note.md"], releases: true },
    );
    expect(body).not.toContain("..");
  });
});

describe("the points the AI settled (I3)", () => {
  it("are told as what we went with, with a lead line, and a decided point is left alone", () => {
    const layer = [
      "## Use cases",
      "",
      "- not a choice — kept",
      "",
      "## To judge at G1",
      "",
      "- Names may repeat — adopted: allowed.",
      "- Sorting — decided by ana: by date",
    ].join("\n");
    const out = choicesOf(layer, textsOf("en"));
    expect(out).toContain("## Choices already made");
    expect(out).toContain("Nothing to decide unless you disagree with these:");
    expect(out).toContain("- Names may repeat — We went with: allowed. Say so if you disagree.");
    expect(out).toContain("- Sorting — decided by ana: by date");
    expect(out).toContain("- not a choice — kept");
    expect(out).not.toContain("adopted");
  });
});

import { describe, expect, it } from "vitest";
import { githubAdapter, vanishing } from "../../src/adapters/github.js";
import { humanLayerOf, renderClosed, renderNoticeClosed } from "../../src/adapters/github-text.js";
import type { Event } from "../../src/core/events.js";
import { sync } from "../../src/core/sync.js";
import { createEpic, ev, gateMessage, merged, openChange, spec, work } from "../core/builders.js";
import { rig } from "./rig.js";

const W = work("w");
const A = spec("w", "a");

const EPIC = [
  "---",
  "kind: epic",
  "id: w",
  "---",
  "",
  "<!-- format notes: hidden -->",
  "",
  "# Rename items",
  "",
  "Shoppers can rename an item.",
  "",
  "## Use cases",
  "",
  "### U1 Rename an item",
  "",
  "A shopper renames an item and keeps its place.",
  "",
  "## To judge at G1",
  "",
  "- Names may repeat — adopted",
  "",
  "<!-- precise layer -->",
  "",
  "## Goals",
  "",
  "### E1 secret precise goal",
].join("\n");

const atG1 = (): Event[] => [
  createEpic("w"),
  gateMessage("g1", W, "G1"),
  openChange("c1", W, "G1"),
];
const withDoc = (r: ReturnType<typeof rig>) => ({
  ...r.run,
  adapters: [
    githubAdapter({
      repo: () => ({ host: r.host, forum: r.forum, base: () => "main" }),
      epicPath: () => "docs/epics/w/epic.md",
    }),
  ],
});

describe("the start gate's description shows what the person judges (H1, H2)", () => {
  it("carries the epic's human layer, without front matter, comments or the precise layer", () => {
    const layer = humanLayerOf(EPIC);
    expect(layer).toContain("# Rename items");
    expect(layer).toContain("## Use cases");
    expect(layer).toContain("## To judge at G1");
    expect(layer).not.toContain("secret precise goal");
    expect(layer).not.toContain("format notes");
    expect(layer).not.toContain("kind: epic");
  });

  it("is on the pull request, with a link, and defines the two paths once", async () => {
    const r = rig(atG1());
    r.host.files.set("#c1:docs/epics/w/epic.md", EPIC);
    await sync(r.log, undefined, withDoc(r));
    const body = r.host.changes.get("#c1")?.body ?? "";
    expect(body).toContain("A shopper renames an item and keeps its place.");
    expect(body).not.toContain("secret precise goal");
    expect(body).toContain(
      "Full document: [read it in full](https://example.test/blob/#c1/docs/epics/w/epic.md)",
    );
    expect(body.match(/full design path = /g)).toHaveLength(1);
  });

  it("is cut when long, and says nothing extra without a document", async () => {
    const long = EPIC.replace("A shopper renames", `${"word ".repeat(1200)}\n\nA shopper renames`);
    const r = rig(atG1());
    r.host.files.set("#c1:docs/epics/w/epic.md", long);
    await sync(r.log, undefined, withDoc(r));
    const body = r.host.changes.get("#c1")?.body ?? "";
    expect(body).toContain("…see the file");
    expect(body.length).toBeLessThan(6500);
    const none = rig(atG1());
    await sync(none.log, undefined, withDoc(none));
    expect(none.host.changes.get("#c1")?.body).not.toContain("What you are judging");
  });

  it("is refreshed when the document changes", async () => {
    const r = rig(atG1());
    r.host.files.set("#c1:docs/epics/w/epic.md", EPIC);
    const run = withDoc(r);
    await sync(r.log, undefined, run);
    r.host.files.set("#c1:docs/epics/w/epic.md", EPIC.replace("keeps its place", "loses nothing"));
    await sync(r.log, undefined, run);
    expect(r.host.changes.get("#c1")?.body).toContain("loses nothing");
  });
});

describe("a started notice says which attempt it answered (H6)", () => {
  it("names the attempt after the first", async () => {
    const r = rig([
      createEpic("w"),
      gateMessage("g1", W, "G1"),
      openChange("change-w-g1-2", W, "G1"),
      merged("change-w-g1-2", W),
    ]);
    await r.host.openChange({
      branch: "#change-w-g1-2",
      base: "main",
      title: "",
      body: "",
      draft: false,
    });
    const pr = r.host.changes.get("#change-w-g1-2");
    if (pr) pr.state = "merged";
    await sync(r.log, undefined, r.run);
    const said = (r.forum.comments_.get(1) ?? []).map((c) => c.body).join("\n");
    expect(said).toContain("**Started (plan, attempt 2).**");
  });
});

describe("closed comments are one short line (H7)", () => {
  it("does not repeat what a closed notice said", () => {
    const out = renderNoticeClosed("pause:w", "**No longer needed:** the pause is over.");
    expect(out).not.toContain("> ");
    expect(out).toContain("the pause is over.");
  });
  it("quotes only the first sentence of a question", () => {
    const out = renderClosed(
      "m",
      `<!-- cupola:text -->\nFirst one. ${"More. ".repeat(50)}\n<!-- /cupola:text -->`,
    );
    expect(out).toContain("> First one.");
    expect(out).not.toContain("More");
  });
});

describe("a comment that is gone is not a warning (H8)", () => {
  const rest = {
    comments: async () => [],
    account: async () => undefined,
    reactions: async () => [],
    closedBy: async () => undefined,
  };
  it("skips an edit or a reaction on a comment that vanished, and retries a post once", async () => {
    let posts = 0;
    const gone = () => new Error("gh: Not Found (HTTP 404)");
    const forum = vanishing(
      {
        ...rest,
        post: async () => {
          posts++;
          if (posts === 1) throw gone();
          return "7";
        },
        edit: async () => {
          throw gone();
        },
        addReaction: async () => {
          throw gone();
        },
      },
      async () => {},
    );
    await expect(forum.edit("1", "x")).resolves.toBeUndefined();
    await expect(forum.addReaction("1", "eyes")).resolves.toBeUndefined();
    await expect(forum.post(1, "x")).resolves.toBe("7");
    expect(posts).toBe(2);
  });

  it("still reports other failures", async () => {
    const forum = vanishing({
      ...rest,
      post: async () => "1",
      edit: async () => {
        throw new Error("GitHub: rate limit exceeded");
      },
      addReaction: async () => {},
    });
    await expect(forum.edit("1", "x")).rejects.toThrow("rate limit");
  });
});

describe("the pull request does not send a person to a file whose steps it shows (H11)", () => {
  const G2 = (path: string) =>
    `accept spec a (api) of epic "T". This spec delivers: x. To judge it, follow "How to try" in ${path} (on the branch spec/w/a, which the pull request shows). Other specs of this epic are not accepted yet: it may conflict`;
  it("replaces the pointer with the inline section and keeps the logged text", async () => {
    const r = rig([
      createEpic("w"),
      ev("message.opened", A, {
        id: "g2-a",
        messageKind: "gate",
        text: G2("docs/epics/w/a/note.md"),
        blocking: true,
        options: [{ key: "reject" }],
        gate: "G2",
      }),
      openChange("ca", A, "G2"),
    ]);
    r.host.files.set("#ca:docs/epics/w/a/note.md", "## How to try\n\n1. Run it\n");
    await sync(r.log, undefined, r.run);
    const body = r.host.changes.get("#ca")?.body ?? "";
    expect(body).toContain("1. Run it");
    expect(body).not.toContain("To judge it, follow");
    expect(body).not.toContain("on the branch spec/w/a");
    expect(body).toContain("Other specs of this epic are not accepted yet");
    expect(body).toContain("Full note: [read it in full]");
    const logged = r.log.all.find((e) => e.kind === "message.opened");
    expect(JSON.stringify(logged)).toContain("To judge it, follow");
  });
});

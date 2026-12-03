import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { checkEpic, parseEpic } from "../src/epic.js";

/** An example epic, which must pass as written. */
const EXAMPLE = readFileSync(new URL("./fixtures/epic-example.md", import.meta.url), "utf8");
const check = (text: string) =>
  checkEpic("epics/shared-lists/epic.md", text, ["api", "web"]).map((p) => p.message);

describe("the epic format", () => {
  it("reads the example epic, and finds nothing wrong in it", () => {
    const epic = parseEpic(EXAMPLE);
    expect(epic.entries.map((e) => e.id)).toEqual([
      "U1",
      "X1",
      "X2",
      "X3",
      "E1",
      "E4",
      "EA1",
      "C1",
      "C2",
    ]);
    expect(epic.composition.map((c) => c.left)).toEqual([
      "E1",
      "E4",
      "C2.a1",
      "C2.a2",
      "C1.a1",
      "C1.a2",
    ]);
    expect(epic.messages[1]).toMatchObject({
      from: "web",
      to: "api",
      label: "C1 POST /lists/{id}/shares {email}",
    });
    expect(check(EXAMPLE)).toEqual([]);
  });

  it("reports a message between components without a contract, and an assumption nothing discharges", () => {
    const text = EXAMPLE.replace("W->>A: C1 POST", "W->>A: POST").replace("- C1.a2 <= EA1\n", "");
    expect(check(text)).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/message web → api cites no contract/),
        "C1.a2 is on the left of 0 composition lines; it must be on exactly one",
      ]),
    );
  });

  it("reports a requirement no composition implies, a guarantee that does not exist, and a wrong verify", () => {
    const text = EXAMPLE.replace("- E4 <= C1.g2\n", "")
      .replace("- E1 <= C1.g1,", "- E1 <= C1.g9,")
      .replace("- verify: acceptance api\n\n### E1", "- verify: acceptance mobile\n\n### E1");
    expect(check(text)).toEqual(
      expect.arrayContaining([
        "E4 is on the left of 0 composition lines; it must be on exactly one",
        expect.stringMatching(/composition E1: C1.g9 is not a declared guarantee/),
        "X3: mobile has no spec in this epic",
      ]),
    );
  });

  it("reports covers outside the epic's cases, a reused ID, a placeholder, and front matter errors", () => {
    const text = EXAMPLE.replace(
      "covers: lists-cannot-be-shared#S1\n- verify: acceptance-check",
      "covers: other-case#S1\n- verify: acceptance-check",
    )
      .replace("### X3 Only", "### X2 Only")
      .replace("compatibility: required", "compatibility: maybe")
      .replace("Anyone who owns", "{{summary}} Anyone who owns");
    expect(check(text)).toEqual(
      expect.arrayContaining([
        "E1: covers other-case#S1, but other-case is not in cases",
        "X2 is used twice; IDs are never reused",
        "template placeholder left ({{…}})",
        expect.stringMatching(/^front matter compatibility:/),
      ]),
    );
  });

  it("reads inline and multi-line comments as comments, and resolves a participant by its id", () => {
    const text = EXAMPLE.replace(
      "- verify: acceptance api\n\n### E1",
      "- verify: acceptance api <!-- by api's tests -->\n\n### E1",
    )
      .replace("- E4 <= C1.g2\n", "<!-- old -->\n- E4 <= C1.g2\n<!-- a note\n- E4 <= C1.g9\n-->\n")
      .replace("participant A as api", "participant api as The API")
      .replaceAll("A->>", "api->>")
      .replaceAll("A-->>", "api-->>")
      .replaceAll("->>A:", "->>api:")
      .replace("W->>api: C1 POST", "W->>api: POST");
    expect(check(text)).toEqual([expect.stringMatching(/message web → api cites no contract/)]);
  });

  it("reports acceptance without examples, a removed example, a wait cycle, and acceptance-check with one component", () => {
    const text = EXAMPLE.replace("- examples: X3\n", "")
      .replace(
        "- verify: acceptance-check\n\n### X2",
        "- verify: acceptance-check\n- removed: merged into X2\n\n### X2",
      )
      .replace("  - component: api\n", "  - component: api\n    after: [web]\n");
    expect(check(text)).toEqual(
      expect.arrayContaining([
        "E4 is verified by acceptance, which needs the examples it lists",
        "E1: example X1 was removed",
        "specs: api waits for itself through `after`",
      ]),
    );
  });

  it("takes a one-component epic without contracts or composition", () => {
    const one = `---
kind: epic
method: 1
id: shared-lists
title: Owners share lists by email
cases: [lists-cannot-be-shared]
compatibility: not-required
specs:
  - component: api
---

# Owners share lists by email

## U1 Share a list

### X1 Share with someone who has an account
- given: Ana owns "Groceries"
- when: Ana shares it with sam@example.com
- then: Sam has it
- verify: acceptance api

### E1 An owner can share a list by email
- examples: X1
- covers: lists-cannot-be-shared#S1
- verify: acceptance api

<!-- precise layer -->
`;
    expect(check(one)).toEqual([]);
    expect(
      check(
        one.replace("- verify: acceptance api\n\n### E1", "- verify: acceptance-check\n\n### E1"),
      ),
    ).toEqual([
      "X1: a one-component epic has no acceptance check; verify by `acceptance <component>`",
    ]);
    expect(
      check(
        one.replace(
          "<!-- precise layer -->\n",
          "<!-- precise layer -->\n\n### C1 api — Shares\n- rev: 1\n",
        ),
      ),
    ).toEqual(["a one-component epic has no contracts: its requirements are its contract"]);
  });
});

describe("an epic's status", () => {
  it("is awaiting its start while its change is open, and runs its spec once merged", async () => {
    const { execFileSync } = await import("node:child_process");
    const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { main } = await import("../src/main.js");
    const { fakeHost } = await import("./fake-host.js");
    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
    const base = mkdtempSync(join(tmpdir(), "cupola-epic-"));
    const remote = join(base, "remote.git");
    const dir = join(base, "app");
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
    execFileSync("git", ["clone", "-q", remote, dir], { stdio: "ignore" });
    git(dir, "config", "user.email", "ana@example.com");
    git(dir, "config", "user.name", "Ana");
    mkdirSync(join(dir, ".cupola"));
    writeFileSync(
      join(dir, ".cupola", "config.json"),
      JSON.stringify({
        version: 1,
        language: "en",
        hub: "acme/app",
        components: [
          { name: "api", role: "API" },
          { name: "web", path: "web", role: "Web" },
        ],
        host: { kind: "github" },
        tracker: { kind: "files" },
        engine: { kind: "cc-sdd" },
        review: { reviewer: "subagent" },
      }),
    );
    git(dir, "add", ".");
    git(dir, "commit", "-qm", "init");
    git(dir, "push", "-q", "origin", "HEAD:main");
    git(dir, "remote", "set-head", "origin", "main");
    const host = fakeHost();
    const cupola = async (cwd: string, ...argv: string[]) => {
      const out: string[] = [];
      await main([...argv, "--json"], {
        out: (l) => out.push(l),
        err: () => {},
        cwd,
        env: {},
        host: () => host,
      });
      return JSON.parse(out.join("\n"));
    };

    const w = (await cupola(dir, "worktree", "shared-lists")).path as string;
    mkdirSync(join(w, ".cupola/epics", "shared-lists"), { recursive: true });
    writeFileSync(join(w, ".cupola/epics", "shared-lists", "epic.md"), EXAMPLE);
    git(w, "add", ".");
    git(w, "commit", "-qm", "epic: shared-lists");
    expect((await cupola(w, "check")).ok).toBe(true);
    expect(await cupola(w, "status", "shared-lists")).toMatchObject({
      status: "draft",
      next: { command: "cupola-epic-create shared-lists" },
    });

    writeFileSync(join(w, "..", "epic-body.md"), "## To agree\n\n- Read it.\n");
    const change = await cupola(
      w,
      "change",
      "open",
      "shared-lists",
      "--title",
      "Epic",
      "--body-file",
      "../epic-body.md",
      "--ready",
    );
    expect(change.draft).toBe(false);
    expect(await cupola(w, "status", "shared-lists")).toMatchObject({
      work: { kind: "epic", id: "shared-lists", component: "api, web" },
      status: "awaiting-start",
      turn: "human",
      gate: "start",
      next: { command: "cupola-epic-run shared-lists" },
    });

    // A point left for the start gate is a card in the epic's folder: the start gate answers it before merging.
    const cards = join(w, ".cupola/epics", "shared-lists", "cards");
    mkdirSync(cards);
    const card = (answer: string) =>
      `---\nkind: card\nmethod: 1\ncard: 1\ntype: decision\nabout: [E1]\nbecause: one-way-door\nrecommended: A\noptions:\n  A: continue\n  B: continue\nanswer: ${answer}\n---\n\n# Who may see a shared list?\n`;
    writeFileSync(join(cards, "1-who-sees.md"), card(""));
    git(w, "add", ".");
    git(w, "commit", "-qm", "epic: shared-lists card 1");
    expect((await cupola(w, "check")).ok).toBe(true);
    const open = await cupola(w, "status", "shared-lists");
    expect(open).toMatchObject({ status: "awaiting-start", gate: "start", cards: [1] });
    expect(open.next.text).toMatch(/^Answer cards 1 with cupola-decide shared-lists/);
    // An epic's card only continues, is numbered in its name, and the epic is a folder.
    writeFileSync(join(cards, "3-stop.md"), card("").replace("B: continue", "B: abort"));
    writeFileSync(join(w, ".cupola/epics", "old.md"), EXAMPLE);
    expect((await cupola(w, "check")).problems.map((p: { message: string }) => p.message)).toEqual(
      expect.arrayContaining([
        "an epic is a folder: move it to .cupola/epics/old/epic.md",
        "card 1: its file name starts with 1-",
        "an epic's card only continues (its answer is reflected in the epic), not abort",
      ]),
    );
    rmSync(join(cards, "3-stop.md"));
    rmSync(join(w, ".cupola/epics", "old.md"));
    writeFileSync(join(cards, "1-who-sees.md"), card("B"));
    git(w, "commit", "-qam", "decide: shared-lists cards 1");
    expect(await cupola(w, "status", "shared-lists")).toMatchObject({
      status: "awaiting-start",
      cards: [],
      next: { text: expect.stringMatching(/^Read the epic and merge/) },
    });

    // Nothing happens within the time given: the wait says so, at the same status.
    let clock = Date.parse("2026-11-26T00:00:00Z");
    const quiet: string[] = [];
    await main(["wait", "shared-lists", "--timeout", "120", "--json"], {
      out: (l) => quiet.push(l),
      err: () => {},
      cwd: dir,
      env: {},
      host: () => host,
      now: () => new Date(clock),
      sleep: async (ms) => {
        clock += ms;
      },
    });
    expect(JSON.parse(quiet.join("\n"))).toMatchObject({
      waited: true,
      changed: false,
      timedOut: true,
      status: { gate: "start" },
    });
    // The session waits at the start gate with no model running; the human merges while it sleeps.
    const out: string[] = [];
    let slept = 0;
    await main(["wait", "shared-lists", "--interval", "5", "--json"], {
      out: (l) => out.push(l),
      err: () => {},
      cwd: dir,
      env: {},
      host: () => host,
      sleep: async () => {
        slept += 1;
        if (slept < 2) return; // nothing yet: the wait goes on
        git(w, "push", "-q", "origin", "HEAD:main"); // the human merges it
        const merged = host.changes.get("cupola/shared-lists");
        if (merged) merged.state = "merged";
      },
    });
    expect(slept).toBe(2);
    expect(JSON.parse(out.join("\n"))).toMatchObject({
      waited: true,
      changed: true,
      status: {
        status: "in-progress",
        turn: "ai",
        next: { kind: "run", command: "cupola-epic-run shared-lists" },
      },
    });
    // At no gate of the epic's lifecycle, there is nothing to wait for.
    expect(await cupola(dir, "wait", "shared-lists")).toMatchObject({ waited: false });
  });
});

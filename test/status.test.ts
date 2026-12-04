import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { describe as describeStatus, epicRunSession } from "../src/commands/status.js";
import type { Change } from "../src/host/host.js";
import { main } from "../src/main.js";
import { createRecord, next, recordOutcome } from "../src/record.js";
import { ago, deriveStatus } from "../src/status.js";
import { fakeHost } from "./fake-host.js";

const work = { kind: "catalog", id: "catalog-api-sharing", component: "api" };
const draft: Change = { number: 7, url: "https://example.test/pr/7", state: "open", draft: true };

describe("deriveStatus", () => {
  const record = createRecord({ ...work, kind: "catalog", epic: null }, 5);

  it("is the AI's turn before the run starts, naming the command that starts it", () => {
    const r = deriveStatus({ work, change: undefined, record: undefined, cards: [] });
    expect(r).toMatchObject({
      status: "ai-working",
      turn: "ai",
      next: { kind: "run", command: "cupola-spec-run catalog-api-sharing" },
    });
  });

  it("asks for nothing while a run is active", () => {
    const active = {
      id: "a",
      who: "ana@example.com",
      session: "s",
      since: "t",
      cli: "0",
      phase: "tag-pin",
    };
    const r = deriveStatus({ work, change: draft, record: { ...record, active }, cards: [] });
    expect(r.next.kind).toBe("nothing");
    expect(r.run).toEqual({
      phase: "survey-draft",
      active: { id: "a", who: "ana@example.com", session: "s", since: "t" },
    });
    expect(r.next.command).toBe("cupola-spec-run catalog-api-sharing --take-over a");
  });

  it("says who runs it, in which session, and how long ago it started, and how to take it over", () => {
    const active = {
      id: "a",
      who: "ana@example.com",
      session: "s1",
      since: "2026-01-02T10:00:00.000Z",
      cli: "0",
      phase: "tag-pin",
    };
    const r = deriveStatus({
      work,
      change: draft,
      record: { ...record, active },
      cards: [],
      now: new Date("2026-01-02T12:30:00.000Z"),
    });
    expect(r).toMatchObject({ status: "ai-working", turn: "ai", next: { kind: "nothing" } });
    expect(r.next.text).toBe(
      "Running survey-draft: ana@example.com started it in session s1, 2 hours ago (2026-01-02T10:00:00.000Z). " +
        "If that session is gone, take the run over with `cupola-spec-run catalog-api-sharing --take-over a`.",
    );
  });

  it("sends the take-over of a spec its epic runs to the epic's run, by session", () => {
    const active = { id: "a", who: "ana", session: "cupola-e-1-api", since: "t", cli: "0" };
    const r = deriveStatus({
      work: { ...work, kind: "spec", id: "e-api", epic: "e" },
      change: draft,
      record: { ...record, active: { ...active, phase: "tag-pin" } },
      cards: [],
    });
    expect(r.next).toMatchObject({
      kind: "nothing",
      command: "cupola-epic-run e --take-over cupola-e-1-api",
    });
  });

  it("tells how long ago in minutes, hours, or days", () => {
    const now = new Date("2026-01-10T00:00:00.000Z");
    expect(ago("2026-01-09T23:59:30.000Z", now)).toBe("less than a minute ago");
    expect(ago("2026-01-09T23:59:00.000Z", now)).toBe("1 minute ago");
    expect(ago("2026-01-09T23:15:00.000Z", now)).toBe("45 minutes ago");
    expect(ago("2026-01-08T01:00:00.000Z", now)).toBe("47 hours ago");
    expect(ago("2026-01-07T00:00:00.000Z", now)).toBe("3 days ago");
    expect(ago("t", now)).toBeUndefined();
  });

  it("is the human's turn while a revision under agreement plans to change it", () => {
    const r = deriveStatus({
      work,
      change: draft,
      record,
      cards: [],
      revision: {
        text: "R2 of shared-lists plans to redesign it; it waits until the revision is agreed (its start gate)",
        epic: "shared-lists",
        url: "https://example.test/pr/3",
      },
    });
    expect(r).toMatchObject({
      status: "waiting",
      turn: "human",
      next: { kind: "gate", command: "cupola-epic-run shared-lists" },
    });
    expect(r.next.text).toContain(
      "Read the revision of shared-lists and merge its change to agree (https://example.test/pr/3)",
    );
  });

  it("awaits a decision, no gate, while cards are unanswered", () => {
    const card = { card: 2, type: "looks-wrong", file: "2-x.md", effect: null, answered: false };
    const r = deriveStatus({ work, change: draft, record, cards: [card] });
    expect(r).toMatchObject({
      status: "awaiting-decision",
      gate: null,
      cards: [2],
      next: { command: "cupola-decide catalog-api-sharing" },
    });
  });

  it("names its gate in the JSON and the text; a decision is an interrupt, at no gate", () => {
    const ready = { ...draft, draft: false };
    const accepting = deriveStatus({ work, change: ready, record: undefined, cards: [] });
    expect(accepting).toMatchObject({ turn: "human", gate: "acceptance" });
    expect(describeStatus(accepting)).toContain(
      "awaiting acceptance — your turn, at the acceptance gate",
    );
    const card = { card: 1, type: "decision", file: "1-x.md", effect: null, answered: false };
    const deciding = deriveStatus({ work, change: draft, record, cards: [card] });
    expect(deciding).toMatchObject({ status: "awaiting-decision", turn: "human", gate: null });
    expect(describeStatus(deciding)).toContain("awaiting decision — your turn");
    expect(JSON.stringify([accepting, deciding])).not.toMatch(/"G[1-5]"/);
  });

  it("is at acceptance once the change is ready and the record is gone", () => {
    const ready = { ...draft, draft: false };
    const r = deriveStatus({ work, change: ready, record: undefined, cards: [] });
    expect(r).toMatchObject({
      status: "awaiting-acceptance",
      gate: "acceptance",
      next: { command: "cupola-complete catalog-api-sharing" },
    });
    expect(r.next.text).toContain(ready.url);
    expect(r.next.text).toContain("give a No-Go on the change");
    // A host that takes no reactions: the session is the only place to react.
    const plain = deriveStatus({
      work,
      change: ready,
      reach: { read: "`show it`", merge: "merge it with `merge it`", reactions: false },
      record: undefined,
      cards: [],
    });
    expect(plain.next.text).toBe(
      'Read "Needs confirmation" in `show it`, merge it with `merge it`, then run the command; or comment, ask for a try, or give a No-Go with `cupola-decide catalog-api-sharing`.',
    );
  });

  it("answers a comment at acceptance without leaving the gate", () => {
    const ready = { ...draft, draft: false };
    const comment = { id: "thread:1", kind: "comment" as const, who: "ana", at: "t" };
    const r = deriveStatus({
      work,
      change: ready,
      record: undefined,
      cards: [],
      gate: { reactions: [comment], tries: [1] },
    });
    expect(r).toMatchObject({
      status: "awaiting-acceptance",
      gate: "acceptance",
      turn: "ai",
      reactions: [comment],
      tries: [1],
      next: { kind: "run", command: "cupola-respond catalog-api-sharing" },
    });
    // Answered, it is the human's gate again, the try still told.
    const after = deriveStatus({
      work,
      change: ready,
      record: undefined,
      cards: [],
      gate: { reactions: [], tries: [1] },
    });
    expect(after).toMatchObject({
      status: "awaiting-acceptance",
      turn: "human",
      next: { command: "cupola-complete catalog-api-sharing" },
    });
    expect(after.next.text).toContain("Tries built: try-1");
    // Reactions that could not be read are said, not dropped.
    const unread = deriveStatus({
      work,
      change: ready,
      record: undefined,
      cards: [],
      gate: { unread: "more than 100 remarks" },
    });
    expect(unread.unread).toBe("more than 100 remarks");
    expect(unread.next.text).toMatch(/could not be read \(more than 100 remarks\)/);
  });

  it("asks the giver of a No-Go without content, and goes back once answered", () => {
    const ready = { ...draft, draft: false };
    const asking = {
      card: 5,
      type: "no-go",
      file: "5-x.md",
      effect: null,
      answered: false,
      ask: ["ana"],
    };
    expect(deriveStatus({ work, change: ready, record: undefined, cards: [asking] })).toMatchObject(
      {
        status: "awaiting-decision",
        cards: [5],
        ask: [{ card: 5, ask: ["ana"] }],
        next: { command: "cupola-decide catalog-api-sharing" },
      },
    );
    const answered = { ...asking, effect: "continue", answered: true, redo: "survey-draft" };
    expect(
      deriveStatus({ work, change: ready, record: undefined, cards: [answered] }),
    ).toMatchObject({
      status: "ai-working",
      next: { command: "cupola-spec-run catalog-api-sharing" },
    });
  });

  it("resumes from a No-Go even while the change is still ready", () => {
    const back = {
      card: 4,
      type: "no-go",
      file: "4-x.md",
      effect: "continue",
      answered: true,
      redo: "tag-pin",
    };
    const r = deriveStatus({
      work,
      change: { ...draft, draft: false },
      record: undefined,
      cards: [back],
    });
    expect(r).toMatchObject({
      status: "ai-working",
      next: { command: "cupola-spec-run catalog-api-sharing" },
    });
  });

  it("points to cupola-decide when an answer that ends the run is not carried out", () => {
    const card = { card: 1, type: "stop-fix", file: "1-x.md", effect: "to-case", answered: true };
    const r = deriveStatus({ work, change: draft, record, cards: [card] });
    expect(r.next).toMatchObject({
      command: "cupola-decide catalog-api-sharing",
      text: expect.stringMatching(/to-case/),
    });
  });

  it("says the run finishes the work when every phase is done", () => {
    const finished = {
      ...record,
      phases: record.phases.map((p) => ({ ...p, state: "done" as const })),
    };
    const r = deriveStatus({ work, change: draft, record: finished, cards: [] });
    expect(r.next.text).toMatch(/removes the record, marks the change ready/);
  });

  it("is done when merged and dropped when closed", () => {
    expect(
      deriveStatus({ work, change: { ...draft, state: "merged" }, record, cards: [] }).status,
    ).toBe("done");
    expect(
      deriveStatus({ work, change: { ...draft, state: "closed" }, record, cards: [] }).status,
    ).toBe("dropped");
  });

  it("names cupola-complete after a merge while the work's worktree is still here", () => {
    const merged = { ...draft, state: "merged" as const };
    expect(deriveStatus({ work, change: merged, record, cards: [], untidy: true })).toMatchObject({
      status: "done",
      turn: "human",
      next: { kind: "run", command: `cupola-complete ${work.id}` },
    });
    expect(deriveStatus({ work, change: merged, record, cards: [] }).next.kind).toBe("nothing");
  });

  describe("a run stopped at blocked", () => {
    const runner = { who: "ana@example.com", session: "s1", cli: "0", now: "2026-11-19T00:00:00Z" };
    const at = (now: string) => ({ ...runner, now, commit: "abc1234" });
    const started = next(record, [], runner).record;
    const blocked = recordOutcome(
      started,
      { phase: "survey-draft", result: "blocked", blocker: "gh auth expired.", note: "stopped" },
      at("2026-11-19T00:10:00Z"),
    ).record;

    it("is the human's turn, with its reason and the command that resumes it", () => {
      const r = deriveStatus({ work, change: draft, record: blocked, cards: [] });
      expect(r).toMatchObject({
        status: "blocked",
        turn: "human",
        gate: null,
        blocked: { blocker: "gh auth expired", at: "2026-11-19T00:10:00Z" },
        next: { kind: "run", command: "cupola-spec-run catalog-api-sharing" },
      });
      expect(r.next.text).toBe(
        "Blocked at survey-draft: gh auth expired. Fix that, then resume the run.",
      );
    });

    it("is no longer blocked once the run resumes, or the phase is done", () => {
      const resumed = next(blocked, [], { ...runner, now: "2026-11-19T01:00:00Z" }).record;
      expect(deriveStatus({ work, change: draft, record: resumed, cards: [] }).status).toBe(
        "ai-working",
      );
      // The session that resumed it ended before recording anything: not blocked either.
      const left = { ...resumed, active: null };
      expect(deriveStatus({ work, change: draft, record: left, cards: [] }).status).toBe(
        "ai-working",
      );
      const done = recordOutcome(
        resumed,
        { phase: "survey-draft", result: "done", note: "ok" },
        at("2026-11-19T01:10:00Z"),
      ).record;
      const r = deriveStatus({ work, change: draft, record: done, cards: [] });
      expect(r).toMatchObject({ status: "ai-working", turn: "ai" });
      expect(r.blocked).toBeUndefined();
    });
  });
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

const config = {
  version: 1,
  language: "en",
  hub: "acme/app",
  components: [{ name: "api", path: "services/api", role: "API" }],
  host: { kind: "github" },
  tracker: { kind: "files" },
  engine: { kind: "cc-sdd" },
  review: { reviewer: "subagent" },
};

describe("cupola status", () => {
  /** A hub on main, and a work branch with a catalog spec pushed to origin. */
  function project() {
    const base = mkdtempSync(join(tmpdir(), "cupola-status-"));
    const remote = join(base, "remote.git");
    const hub = join(base, "hub");
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
    execFileSync("git", ["init", "-q", "-b", "main", hub]);
    git(hub, "config", "user.email", "ana@example.com");
    git(hub, "config", "user.name", "Ana");
    mkdirSync(join(hub, ".cupola"));
    writeFileSync(join(hub, ".cupola", "config.json"), JSON.stringify(config));
    git(hub, "add", ".");
    git(hub, "commit", "-qm", "init");
    git(hub, "remote", "add", "origin", remote);
    git(hub, "push", "-qu", "origin", "main");
    git(hub, "switch", "-qc", "cupola/catalog-api-sharing");
    const specs = join(hub, ".cupola", "specs");
    mkdirSync(specs, { recursive: true });
    writeFileSync(
      join(specs, "catalog-api-sharing.md"),
      "---\nkind: catalog\nmethod: 1\nid: catalog-api-sharing\ncomponent: api\narea: sharing\nfiled: 2026-11-19\nfiled-by: cupola-catalog\n---\n",
    );
    git(hub, "add", ".");
    git(hub, "commit", "-qm", "file catalog spec");
    git(hub, "push", "-qu", "origin", "HEAD");
    git(hub, "switch", "-q", "main");
    return { hub, remote };
  }

  async function status(cwd: string, change: Change | undefined) {
    const out: string[] = [];
    const err: string[] = [];
    const code = await main(["status", "catalog-api-sharing", "--json"], {
      out: (l) => out.push(l),
      err: (l) => err.push(l),
      cwd,
      env: {},
      host: () => fakeHost(change),
    });
    return { code, json: JSON.parse(out.join("\n")), err };
  }

  it("reads the work item from origin's branch while the hub is on main", async () => {
    const { hub } = project();
    const result = await status(hub, draft);
    expect(result.json).toMatchObject({
      work: { kind: "catalog", id: "catalog-api-sharing", component: "api" },
      status: "ai-working",
      change: draft,
      next: { command: "cupola-spec-run catalog-api-sharing" },
    });
  });

  it("follows the run pushed by another checkout", async () => {
    const { hub, remote } = project();
    const other = join(hub, "..", "other");
    execFileSync("git", ["clone", "-q", "-b", "cupola/catalog-api-sharing", remote, other]);
    git(other, "config", "user.email", "kim@example.com");
    git(other, "config", "user.name", "Kim");
    const run = await main(["run", "next", "catalog-api-sharing", "--json", "--session", "s9"], {
      out: () => {},
      err: () => {},
      cwd: other,
      env: {},
      host: () => fakeHost(),
    });
    expect(run).toBe(0);

    const result = await status(hub, draft);
    expect(result.json.run).toMatchObject({
      phase: "survey-draft",
      active: { who: "kim@example.com", session: "s9" },
    });
    expect(result.json.next.kind).toBe("nothing");
  });

  it("finds a merged item on main after its branch is gone", async () => {
    const { hub, remote } = project();
    git(hub, "merge", "-q", "--ff-only", "origin/cupola/catalog-api-sharing");
    git(remote, "branch", "-D", "cupola/catalog-api-sharing");
    rmSync(join(hub, ".git", "refs", "remotes", "origin", "cupola"), {
      recursive: true,
      force: true,
    });
    const result = await status(hub, { ...draft, state: "merged", draft: false });
    expect(result.json.status).toBe("done");
  });

  it("reports an unknown work item", async () => {
    const { hub } = project();
    const out: string[] = [];
    const code = await main(["status", "nope", "--json"], {
      out: (l) => out.push(l),
      err: () => {},
      cwd: hub,
      env: {},
      host: () => fakeHost(),
    });
    expect(code).toBe(1);
    expect(JSON.parse(out[0] ?? "{}").error).toMatch(/no work item nope/);
  });

  it("reads a local branch that is ahead of origin, after a push that failed", async () => {
    const { hub } = project();
    git(hub, "switch", "-q", "cupola/catalog-api-sharing");
    await main(["run", "next", "catalog-api-sharing", "--json", "--session", "s1"], {
      out: () => {},
      err: () => {},
      cwd: hub,
      env: {},
      host: () => fakeHost(),
    });
    git(hub, "reset", "-q", "--soft", "HEAD~1");
    git(hub, "commit", "-qm", "unpushed record");
    git(hub, "push", "-qf", "origin", "HEAD~1:refs/heads/cupola/catalog-api-sharing");
    git(hub, "switch", "-q", "main");
    const result = await status(hub, draft);
    expect(result.json.run.active).toMatchObject({ session: "s1" });
  });

  it("does not hide an invalid document on the branch", async () => {
    const { hub } = project();
    git(hub, "switch", "-q", "cupola/catalog-api-sharing");
    const path = join(hub, ".cupola", "specs", "catalog-api-sharing.md");
    writeFileSync(path, "---\nkind: catalog\nmethod: 1\nid: something-else\ncomponent: api\n---\n");
    git(hub, "commit", "-qam", "break it");
    git(hub, "push", "-q");
    git(hub, "switch", "-q", "main");
    const out: string[] = [];
    const code = await main(["status", "catalog-api-sharing", "--json"], {
      out: (l) => out.push(l),
      err: () => {},
      cwd: hub,
      env: {},
      host: () => fakeHost(draft),
    });
    expect(code).toBe(1);
    expect(JSON.parse(out[0] ?? "{}").error).toMatch(/id is something-else/);
  });
});

describe("epicRunSession", () => {
  const at = (id: string, session: string | null) => ({
    id,
    active: session ? { session } : null,
  });

  it("is read from the runners the epic's run has running, never from a spec run on its own", () => {
    expect(
      epicRunSession("share", [
        at("share-api", "cupola-share-1763629200-api"),
        at("share-web", "cupola-share-1763629200-web"),
        at("share-db", null),
      ]),
    ).toEqual({ session: "cupola-share-1763629200", specs: ["share-api", "share-web"] });
    expect(
      epicRunSession("share", [
        at("share-api", "cupola-share-api-1763629200"),
        at("share-api-2", "cupola-share-api-2-1763629200"),
        at("share-web", "s1"),
      ]),
    ).toBeUndefined();
  });
});

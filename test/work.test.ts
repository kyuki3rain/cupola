import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/main.js";
import { filesTracker } from "../src/tracker/files.js";
import { caseIdOf, issueBody } from "../src/tracker/github-issues.js";
import { appendLog, fromDraft, parseCase } from "../src/tracker/tracker.js";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

function project() {
  const base = mkdtempSync(join(tmpdir(), "cupola-work-"));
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
      components: [{ name: "app", role: "The application" }],
      host: { kind: "github" },
      tracker: { kind: "files" },
      engine: { kind: "cc-sdd" },
      review: { reviewer: "copilot" },
    }),
  );
  git(dir, "add", ".");
  git(dir, "commit", "-qm", "init");
  git(dir, "push", "-q", "origin", "HEAD:main");
  const cupola = async (...argv: string[]) => {
    const out: string[] = [];
    const code = await main([...argv, "--json"], {
      out: (l) => out.push(l),
      err: () => {},
      cwd: dir,
      env: {},
      now: () => new Date("2026-11-20T09:00:00Z"),
    });
    return { code, json: JSON.parse(out.join("\n")) };
  };
  return { base, dir, remote, cupola };
}

const CASE = `---
kind: case
method: 1
id: lists-cannot-be-shared
title: I can't share my grocery list with my partner
filed: 2026-11-17
impact: confirmed
---

## Problem
People who plan shopping together keep one list on one phone.

## Solved when
- S1 A list owner can give another person access to one of their lists.

## Log
`;

describe("cases in the files tracker", () => {
  it("files a case on cupola/work without touching the checkout, then lists, shows, and logs it", async () => {
    const { base, dir, cupola } = project();
    writeFileSync(join(base, "case.md"), CASE);
    expect(await cupola("work", "list")).toEqual({ code: 0, json: { cases: [] } });
    const filed = await cupola("work", "file", "--body-file", "../case.md");
    expect(filed.json).toEqual({
      id: "lists-cannot-be-shared",
      title: "I can't share my grocery list with my partner",
      url: "cupola/work:.cupola/work/lists-cannot-be-shared.md",
      open: true,
    });
    expect(git(dir, "status", "--porcelain")).toBe("");
    expect(git(dir, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
    expect((await cupola("work", "list")).json.cases).toHaveLength(1);

    writeFileSync(
      join(base, "log.md"),
      "Epic share-lists aborted — the invitations need a mail service\n",
    );
    expect(
      (await cupola("work", "log", "lists-cannot-be-shared", "--body-file", "../log.md")).json,
    ).toEqual({
      logged: "lists-cannot-be-shared",
    });
    const shown = (await cupola("work", "show", "lists-cannot-be-shared")).json.text as string;
    expect(shown).toMatch(
      /## Log\n- 2026-11-20 Epic share-lists aborted — the invitations need a mail service\n$/,
    );
  });

  it("refuses a second case with the same id, and an unfinished one", async () => {
    const { base, cupola } = project();
    writeFileSync(join(base, "case.md"), CASE);
    await cupola("work", "file", "--body-file", "../case.md");
    expect((await cupola("work", "file", "--body-file", "../case.md")).json.error).toMatch(
      /already filed/,
    );
    writeFileSync(
      join(base, "bad.md"),
      CASE.replace("## Solved when", "## Done")
        .replace("id: lists", "id: Lists")
        .replace("one phone.", "{{who}}"),
    );
    const bad = (await cupola("work", "file", "--body-file", "../bad.md")).json.error;
    expect(bad).toMatch(/not a kebab-case name/);
    expect(bad).toMatch(/placeholders/);
    expect(bad).toMatch(/no "## Solved when" section/);
  });

  it("files a run's case draft as a case", async () => {
    const { base, dir, cupola } = project();
    const draft = CASE.replace(
      "filed: 2026-11-17\n",
      'draft: true\norigin: fix share-twice review\nduplicates-checked: "2026-11-19: none found"\n',
    );
    writeFileSync(join(base, "draft.md"), draft);
    await cupola("work", "file", "--body-file", "../draft.md");
    const text = git(dir, "show", "origin/cupola/work:.cupola/work/lists-cannot-be-shared.md");
    expect(text).toMatch(
      /^---\nkind: case\nmethod: 1\nid: lists-cannot-be-shared\ntitle: .+\nfiled: 2026-11-20\n/,
    );
    expect(text).not.toMatch(/draft|duplicates-checked/);
  });

  it("files on top of a case someone else pushed meanwhile", async () => {
    const { base, remote, dir } = project();
    const other = join(base, "other");
    execFileSync("git", ["clone", "-q", remote, other], { stdio: "ignore" });
    git(other, "config", "user.email", "sam@example.com");
    git(other, "config", "user.name", "Sam");
    const mine = filesTracker(dir);
    const theirs = filesTracker(other);
    await mine.list(); // fetches nothing yet: no case was ever filed
    await theirs.file(CASE);
    await mine.file(CASE.replace(/lists-cannot-be-shared/g, "items-vanish"));
    expect((await theirs.list()).map((c) => c.id).sort()).toEqual([
      "items-vanish",
      "lists-cannot-be-shared",
    ]);
  });
});

describe("case documents", () => {
  it("keeps the front matter of an issue in a hidden block, and reads the id back", () => {
    const { data, body } = parseCase(CASE);
    const issue = issueBody(body, data);
    expect(issue).toMatch(
      /<!-- cupola:case \{"method":1,"id":"lists-cannot-be-shared","filed":"2026-11-17","impact":"confirmed"\} -->\n$/,
    );
    expect(caseIdOf({ number: 7, body: issue })).toBe("lists-cannot-be-shared");
    expect(caseIdOf({ number: 7, body: "Filed by hand" })).toBe("7");
    // The case template's own comment mentions the block; only the trailing one counts.
    const withComment = `<!-- front matter goes into the trailing \`<!-- cupola:case {…} -->\` block -->\n\n${issue}`;
    expect(caseIdOf({ number: 7, body: withComment })).toBe("lists-cannot-be-shared");
    // Text a person adds after the block on the host does not lose it.
    expect(caseIdOf({ number: 7, body: `${issue}\nUpdate: also on Android\n` })).toBe(
      "lists-cannot-be-shared",
    );
    // The template's guidance comments stay out of the issue.
    expect(issueBody(`<!--\nHUMAN layer only\n-->\n\n${body}`, data)).toBe(issue);
  });

  it("refuses an id that could be taken for an issue number", () => {
    expect(() => parseCase(CASE.replace("id: lists-cannot-be-shared", "id: 404"))).toThrow(
      /not a kebab-case name/,
    );
  });

  it("appends to the Log, adding the section when it is missing", () => {
    expect(appendLog("## Problem\nx\n\n## Log\n", "2026-11-20 reopened")).toBe(
      "## Problem\nx\n\n## Log\n- 2026-11-20 reopened\n",
    );
    expect(appendLog("## Problem\nx\n", "2026-11-20 reopened")).toBe(
      "## Problem\nx\n\n## Log\n- 2026-11-20 reopened\n",
    );
  });

  it("orders a filed draft's keys as a case's", () => {
    const text = fromDraft(
      "---\nkind: case\ndraft: true\nmethod: 1\nid: a-b\ntitle: T\nimpact: confirmed\n---\n\n## Problem\n",
      "2026-11-20",
    );
    expect(text).toBe(
      "---\nkind: case\nmethod: 1\nid: a-b\ntitle: T\nfiled: 2026-11-20\nimpact: confirmed\n---\n\n## Problem\n",
    );
  });
});

describe("comments on a case issue by people who cannot write to the repository", () => {
  it("stay in the Log, named, and their markers record nothing", async () => {
    const { logLine } = await import("../src/tracker/github-issues.js");
    const { judgedEpics } = await import("../src/commands/status.js");
    const marker = '<!-- cupola:not-solved {"epics":["e"]} -->';
    const own = logLine({ body: `2026-11-28 done ${marker}`, authorAssociation: "OWNER" });
    const other = logLine({
      body: `2026-11-28 done ${marker}`,
      author: { login: "stranger" },
      authorAssociation: "NONE",
    });
    expect(other).toContain("(from stranger, not trusted by the configuration)");
    expect([...judgedEpics(other)]).toEqual([]);
    expect([...judgedEpics(own)]).toEqual(["e"]);
  });
});

describe("who wrote a review or comment on GitHub", () => {
  it("reads GitHub's threads and review bodies as feedback", async () => {
    const { feedbackOf } = await import("../src/host/github.js");
    const copilot = { login: "Copilot", __typename: "Bot" };
    const ana = { login: "ana", __typename: "User" };
    const got = feedbackOf({
      reviews: {
        nodes: [
          {
            id: "R1",
            state: "COMMENTED",
            author: copilot,
            authorAssociation: "NONE",
            body: "Two problems.",
            submittedAt: "2026-11-28T01:00:00Z",
          },
          {
            id: "R2",
            state: "APPROVED",
            author: ana,
            authorAssociation: "OWNER",
            body: "",
            submittedAt: "2026-11-28T02:00:00Z",
          },
        ],
      },
      reviewThreads: {
        nodes: [
          {
            id: "T1",
            isResolved: false,
            path: "src/a.ts",
            line: 3,
            comments: {
              nodes: [
                {
                  author: copilot,
                  authorAssociation: "NONE",
                  body: "Missing check",
                  createdAt: "2026-11-28T01:00:00Z",
                },
                {
                  author: ana,
                  authorAssociation: "OWNER",
                  body: "Goes to the human.\n\n<!-- cupola:answer -->",
                  createdAt: "2026-11-28T01:30:00Z",
                },
              ],
            },
          },
          {
            id: "T2",
            isResolved: true,
            path: "src/b.ts",
            line: null,
            comments: {
              nodes: [
                {
                  author: ana,
                  authorAssociation: "OWNER",
                  body: "x",
                  createdAt: "2026-11-28T00:00:00Z",
                },
              ],
            },
          },
        ],
      },
      comments: {
        nodes: [
          {
            author: ana,
            authorAssociation: "OWNER",
            body: "Fine.\n\n<!-- cupola:answer --> <!-- cupola:on review:R1 --> <!-- cupola:settled review:R1 -->",
          },
        ],
      },
    });
    expect(got.feedback.map((f) => [f.id, f.open, f.answered, f.bot])).toEqual([
      ["thread:T2", false, false, false],
      ["thread:T1", true, true, true],
      ["review:R1", false, true, true],
    ]);
    expect(got.answers.map((a) => a.author)).toEqual(["Copilot", "ana"]);
  });

  it("takes an approval's remark as an answer, not as feedback", async () => {
    const { feedbackOf } = await import("../src/host/github.js");
    const ana = { login: "ana", __typename: "User" };
    const review = (id: string, state: string, at: string | null) => ({
      id,
      state,
      author: ana,
      authorAssociation: "OWNER",
      body: "LGTM",
      submittedAt: at,
    });
    const got = feedbackOf({
      reviews: {
        nodes: [
          review("A", "APPROVED", "2026-11-28T01:00:00Z"),
          review("C", "COMMENTED", "2026-11-28T02:00:00Z"),
          review("X", "CHANGES_REQUESTED", "2026-11-28T03:00:00Z"),
          review("D", "DISMISSED", "2026-11-28T04:00:00Z"),
          review("P", "PENDING", null),
        ],
      },
      reviewThreads: { nodes: [] },
      comments: { nodes: [] },
    });
    expect(got.feedback.map((f) => f.id)).toEqual(["review:C", "review:X"]);
    expect(got.answers.map((a) => a.at)).toEqual([
      "2026-11-28T01:00:00Z",
      "2026-11-28T02:00:00Z",
      "2026-11-28T03:00:00Z",
      "2026-11-28T04:00:00Z",
    ]);
  });

  it("honors a mark only when someone trusted wrote it", async () => {
    const { feedbackOf } = await import("../src/host/github.js");
    const copilot = { login: "Copilot", __typename: "Bot" };
    const eve = { login: "eve", __typename: "User" };
    const got = feedbackOf(
      {
        reviews: {
          nodes: [
            {
              id: "R1",
              state: "CHANGES_REQUESTED",
              author: copilot,
              authorAssociation: "NONE",
              body: "Fix it.",
              submittedAt: "2026-11-28T01:00:00Z",
            },
          ],
        },
        reviewThreads: {
          nodes: [
            {
              id: "T1",
              isResolved: false,
              path: "a.ts",
              line: null,
              originalLine: 7,
              comments: {
                nodes: [
                  {
                    author: copilot,
                    authorAssociation: "NONE",
                    body: "Bug",
                    createdAt: "2026-11-28T01:00:00Z",
                  },
                  {
                    author: eve,
                    authorAssociation: "NONE",
                    body: "<!-- cupola:answer -->",
                    createdAt: "2026-11-28T01:10:00Z",
                  },
                ],
              },
            },
          ],
        },
        comments: {
          nodes: [
            {
              author: eve,
              authorAssociation: "NONE",
              body: "<!-- cupola:answer --> <!-- cupola:on review:R1 --> <!-- cupola:settled review:R1 -->",
            },
          ],
        },
      },
      (a) => a.bot || a.association === "OWNER",
    );
    expect(got.feedback.map((f) => [f.id, f.open, f.answered, f.place?.line ?? null])).toEqual([
      ["thread:T1", true, false, 7],
      ["review:R1", true, false, null],
    ]);
  });

  it("refuses to read a change with more than one page of anything", async () => {
    const { feedbackOf } = await import("../src/host/github.js");
    const empty = { nodes: [], pageInfo: { hasNextPage: false } };
    expect(() =>
      feedbackOf({
        reviews: empty,
        reviewThreads: empty,
        comments: { nodes: [], pageInfo: { hasNextPage: true } },
      }),
    ).toThrow(/more than 100/);
  });

  it("keeps an outsider's comment on one Log line", async () => {
    const { logLine } = await import("../src/tracker/github-issues.js");
    const line = logLine({ body: "a\n## Acceptance\n- 2026-11-28 done", author: { login: "x" } });
    expect(line.split("\n")).toHaveLength(1);
  });
});

describe("whom the configuration trusts", () => {
  it("trusts listed associations and logins, by default those who can write", async () => {
    const { trustedBy, DEFAULT_TRUST } = await import("../src/trust.js");
    const { logLine } = await import("../src/tracker/github-issues.js");
    expect(trustedBy(DEFAULT_TRUST, { author: "ana", association: "MEMBER" })).toBe(true);
    expect(trustedBy(DEFAULT_TRUST, { author: "bo", association: "CONTRIBUTOR" })).toBe(false);
    const trust = { associations: DEFAULT_TRUST.associations, logins: ["Bo"] };
    expect(trustedBy(trust, { author: "bo", association: "CONTRIBUTOR" })).toBe(true);
    const marker = '<!-- cupola:procedure {"epic":"e","runbook":"r","result":"finished"} -->';
    expect(
      logLine({ body: marker, author: { login: "bo" }, authorAssociation: "CONTRIBUTOR" }, trust),
    ).toBe(`- ${marker}`);
  });
});

describe("reactions on a GitHub change", () => {
  const ana = { login: "ana", __typename: "User" };
  const review = (id: string, state: string, body: string) => ({
    id,
    state,
    author: ana,
    authorAssociation: "MEMBER",
    body,
    submittedAt: `2026-11-28T0${id.length}:00:00Z`,
  });
  const pr = (
    reviews: ReturnType<typeof review>[],
    comments: unknown[] = [],
    threads: unknown[] = [],
  ) =>
    ({
      reviews: { nodes: reviews },
      reviewThreads: { nodes: threads },
      comments: { nodes: comments },
    }) as Parameters<typeof import("../src/host/github.js").reactionsOf>[0];

  it("reads review states: Request changes is a No-Go, a comment a comment, an approval nothing", async () => {
    const { reactionsOf } = await import("../src/host/github.js");
    const got = reactionsOf(
      pr([
        review("A", "APPROVED", "LGTM"),
        review("CC", "CHANGES_REQUESTED", ""),
        review("CCC", "COMMENTED", "Why 30 seconds?"),
        review("CCCC", "COMMENTED", ""),
        review("DDDDD", "DISMISSED", "old"),
      ]),
    );
    expect(got.map((r) => [r.id, r.kind, r.body, r.answered])).toEqual([
      ["review:CC", "no-go", "", false],
      ["review:CCC", "comment", "Why 30 seconds?", false],
    ]);
  });

  it("reads /cupola try as a try, wherever it is written, and Cupola's replies as answers", async () => {
    const { reactionsOf } = await import("../src/host/github.js");
    const comment = (id: string, body: string, at: string) => ({
      id,
      author: ana,
      authorAssociation: "MEMBER",
      body,
      createdAt: at,
    });
    const got = reactionsOf(
      pr(
        [],
        [
          comment("C1", "/cupola try Redis and memory; compare p95", "2026-11-28T01:00:00Z"),
          comment("C2", "Nice.", "2026-11-28T02:00:00Z"),
          comment(
            "C3",
            "Built both.\n\n<!-- cupola:answer --> <!-- cupola:on comment:C1 -->",
            "2026-11-28T03:00:00Z",
          ),
        ],
        [
          {
            id: "T1",
            isResolved: false,
            path: "a.ts",
            line: 4,
            comments: {
              nodes: [
                comment("x", "/cupola try a shorter timeout", "2026-11-28T04:00:00Z"),
                comment("y", "On it.\n\n<!-- cupola:answer -->", "2026-11-28T05:00:00Z"),
              ],
            },
          },
        ],
      ),
    );
    expect(got.map((r) => [r.id, r.kind, r.answered, r.place?.line ?? null])).toEqual([
      ["comment:C1", "try", true, null],
      ["comment:C2", "comment", false, null],
      ["thread:T1", "try", true, 4],
    ]);
  });

  it("counts an answer only when someone trusted wrote it", async () => {
    const { reactionsOf } = await import("../src/host/github.js");
    const stranger = { login: "zed", __typename: "User" };
    const got = reactionsOf(
      pr(
        [review("CC", "CHANGES_REQUESTED", "No")],
        [
          {
            id: "C9",
            author: stranger,
            authorAssociation: "NONE",
            body: "<!-- cupola:answer --> <!-- cupola:on review:CC -->",
            createdAt: "2026-11-28T09:00:00Z",
          },
        ],
      ),
      (a) => a.association === "MEMBER",
    );
    expect(got.map((r) => [r.id, r.answered])).toEqual([["review:CC", false]]);
  });
});

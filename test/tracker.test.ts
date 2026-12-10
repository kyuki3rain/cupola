import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { filesTracker } from "../src/tracker/files.js";
import { caseIdOf, issueBody, logLine } from "../src/tracker/github-issues.js";
import { appendLog, parseCase } from "../src/tracker/tracker.js";
import { DEFAULT_TRUST, trustedBy } from "../src/trust.js";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

function project() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "cupola-tracker-")));
  const remote = join(base, "remote.git");
  const dir = join(base, "app");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
  const clone = (to: string, name: string) => {
    execFileSync("git", ["clone", "-q", remote, to], { stdio: "ignore" });
    git(to, "config", "user.email", `${name}@example.com`);
    git(to, "config", "user.name", name);
  };
  clone(dir, "ana");
  git(dir, "commit", "--allow-empty", "-qm", "init");
  git(dir, "push", "-q", "origin", "HEAD:main");
  return { base, dir, remote, clone };
}

const CASE = `---
kind: case
method: 1
id: lists-cannot-be-shared
title: I can't share my grocery list with my partner
filed: 2026-11-17
impact: confirmed
---

## Need
People who plan shopping together keep one list on one phone.

## Solved when
- S1 A list owner can give another person access to one of their lists.

## Log
`;

describe("cases in the files tracker", () => {
  it("files a case on cupola/work without touching the checkout, then lists, shows, and logs it", async () => {
    const { dir } = project();
    const tracker = filesTracker(dir);
    expect(await tracker.list()).toEqual([]);
    const filed = await tracker.file(CASE);
    expect(filed).toEqual({
      id: "lists-cannot-be-shared",
      title: "I can't share my grocery list with my partner",
      url: "cupola/work:.cupola/work/lists-cannot-be-shared.md",
      open: true,
    });
    expect(git(dir, "status", "--porcelain")).toBe("");
    expect(git(dir, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
    expect(await tracker.list()).toHaveLength(1);
    await tracker.log("lists-cannot-be-shared", "2026-11-20 Epic share-lists aborted");
    const shown = (await tracker.show("lists-cannot-be-shared"))?.text ?? "";
    expect(shown).toMatch(/## Log\n- 2026-11-20 Epic share-lists aborted\n$/);
  });

  it("refuses a second case with the same id, and an unfinished one", async () => {
    const { dir } = project();
    const tracker = filesTracker(dir);
    await tracker.file(CASE);
    await expect(tracker.file(CASE)).rejects.toThrow(/already filed/);
    const bad = CASE.replace("## Solved when", "## Done")
      .replace("id: lists", "id: Lists")
      .replace("one phone.", "{{who}}");
    await expect(tracker.file(bad)).rejects.toThrow(/not a kebab-case name/);
    await expect(tracker.file(bad)).rejects.toThrow(/placeholders/);
    await expect(tracker.file(bad)).rejects.toThrow(/no "## Solved when" section/);
  });

  it("files on top of a case someone else pushed meanwhile", async () => {
    const { base, dir, clone } = project();
    const other = join(base, "other");
    clone(other, "sam");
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
    expect(appendLog("## Need\nx\n\n## Log\n", "2026-11-20 reopened")).toBe(
      "## Need\nx\n\n## Log\n- 2026-11-20 reopened\n",
    );
    expect(appendLog("## Need\nx\n", "2026-11-20 reopened")).toBe(
      "## Need\nx\n\n## Log\n- 2026-11-20 reopened\n",
    );
  });
});

describe("whom the configuration trusts", () => {
  it("trusts listed associations and logins, by default those who can write", () => {
    expect(trustedBy(DEFAULT_TRUST, { author: "ana", association: "MEMBER" })).toBe(true);
    expect(trustedBy(DEFAULT_TRUST, { author: "bo", association: "CONTRIBUTOR" })).toBe(false);
    const trust = { associations: DEFAULT_TRUST.associations, logins: ["Bo"] };
    expect(trustedBy(trust, { author: "bo", association: "CONTRIBUTOR" })).toBe(true);
  });

  it("keeps a comment of someone not trusted in the Log, named, on one line", () => {
    const own = logLine({ body: "2026-11-28 done", authorAssociation: "OWNER" });
    const other = logLine({
      body: "2026-11-28 done\nand more",
      author: { login: "stranger" },
      authorAssociation: "NONE",
    });
    expect(own).toBe("- 2026-11-28 done");
    expect(other).toContain("(from stranger, not trusted by the configuration)");
    expect(other).not.toContain("\n");
  });
});

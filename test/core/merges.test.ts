import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { findMerged } from "../../src/core/merges.js";
import { forgetRemotes } from "../../src/git.js";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

/** A bare origin with `main`, the checkout Cupola reads from, and a person's own checkout that merges. */
function setup() {
  const base = mkdtempSync(join(tmpdir(), "cupola-merges-"));
  const remote = join(base, "origin.git");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
  const clone = (name: string) => {
    const dir = join(base, name);
    execFileSync("git", ["clone", "-q", remote, dir], { stdio: "ignore" });
    git(dir, "config", "user.email", "t@example.test");
    git(dir, "config", "user.name", "t");
    return dir;
  };
  const person = clone("person");
  put(person, "README.md", "hello\n");
  git(person, "add", "-A");
  git(person, "commit", "-qm", "init");
  git(person, "push", "-q", "origin", "HEAD:main");
  const cupola = clone("cupola");
  return { person, cupola };
}

function put(dir: string, file: string, text: string) {
  mkdirSync(dirname(join(dir, file)), { recursive: true });
  writeFileSync(join(dir, file), text);
}

/** A branch of two commits touching two files, pushed; the person's checkout is back on main. */
function branch(person: string, name: string) {
  git(person, "checkout", "-q", "-b", name, "main");
  put(person, "a.txt", "a1\n");
  git(person, "add", "-A");
  git(person, "commit", "-qm", "a");
  put(person, "dir/b.txt", "b1\n");
  git(person, "add", "-A");
  git(person, "commit", "-qm", "b");
  git(person, "push", "-q", "origin", `HEAD:refs/heads/${name}`);
  const head = git(person, "rev-parse", "HEAD");
  git(person, "checkout", "-q", "main");
  return head;
}

const push = (person: string) => git(person, "push", "-q", "origin", "HEAD:main");

async function merged(cupola: string, ref: string, head?: string) {
  forgetRemotes();
  return findMerged(cupola, [{ change: "c1", ref, head }]);
}

beforeEach(() => forgetRemotes());

describe("merges read from git", () => {
  it("an unmerged change is not merged", async () => {
    const { person, cupola } = setup();
    branch(person, "feat");
    expect(await merged(cupola, "feat")).toEqual([]);
  });

  it("a merge commit is merged: the tip is in the default branch's history", async () => {
    const { person, cupola } = setup();
    branch(person, "feat");
    git(person, "merge", "-q", "--no-ff", "-m", "merge feat", "origin/feat");
    push(person);
    expect(await merged(cupola, "feat")).toEqual([{ change: "c1", how: "ancestor" }]);
  });

  it("a fast-forward is merged", async () => {
    const { person, cupola } = setup();
    branch(person, "feat");
    git(person, "merge", "-q", "--ff-only", "origin/feat");
    push(person);
    expect(await merged(cupola, "feat")).toEqual([{ change: "c1", how: "ancestor" }]);
  });

  it("a squash is merged: the tip is not in the history, its files are on the default branch", async () => {
    const { person, cupola } = setup();
    branch(person, "feat");
    git(person, "merge", "-q", "--squash", "origin/feat");
    git(person, "commit", "-qm", "feat (#1)");
    push(person);
    expect(await merged(cupola, "feat")).toEqual([{ change: "c1", how: "content" }]);
  });

  it("a squash stays merged when later work edits the same file", async () => {
    const { person, cupola } = setup();
    branch(person, "feat");
    git(person, "merge", "-q", "--squash", "origin/feat");
    git(person, "commit", "-qm", "feat (#1)");
    put(person, "a.txt", "a2, edited later\n");
    git(person, "commit", "-qam", "follow-up");
    push(person);
    expect(await merged(cupola, "feat")).toEqual([{ change: "c1", how: "content" }]);
  });

  it("a squash is merged after its branch was deleted, by the tip it had when opened", async () => {
    const { person, cupola } = setup();
    const head = branch(person, "feat");
    // Cupola's checkout has the commits (it saw the branch before the merge).
    git(cupola, "fetch", "-q", "origin", "feat");
    git(person, "merge", "-q", "--squash", "origin/feat");
    git(person, "commit", "-qm", "feat (#1)");
    push(person);
    git(person, "push", "-q", "origin", "--delete", "feat");
    expect(await merged(cupola, "feat", head)).toEqual([{ change: "c1", how: "content" }]);
  });

  it("a merge commit is merged after its branch was deleted", async () => {
    const { person, cupola } = setup();
    const head = branch(person, "feat");
    git(person, "merge", "-q", "--no-ff", "-m", "merge feat", "origin/feat");
    push(person);
    git(person, "push", "-q", "origin", "--delete", "feat");
    expect(await merged(cupola, "feat", head)).toEqual([{ change: "c1", how: "ancestor" }]);
  });

  it("a rebase merge is merged: the commits are rewritten, the files are the same", async () => {
    const { person, cupola } = setup();
    branch(person, "feat");
    // Something lands on main first, so that the rebase really rewrites the commits.
    put(person, "other.txt", "o\n");
    git(person, "add", "-A");
    git(person, "commit", "-qm", "other");
    git(person, "cherry-pick", "origin/feat~1", "origin/feat");
    push(person);
    expect(await merged(cupola, "feat")).toEqual([{ change: "c1", how: "content" }]);
  });

  it("a change whose files differ on the default branch is not merged", async () => {
    const { person, cupola } = setup();
    branch(person, "feat");
    put(person, "a.txt", "something else\n");
    git(person, "add", "-A");
    git(person, "commit", "-qm", "someone's own a.txt");
    push(person);
    expect(await merged(cupola, "feat")).toEqual([]);
  });

  it("names only the changes that are merged", async () => {
    const { person, cupola } = setup();
    branch(person, "one");
    git(person, "checkout", "-q", "-b", "two", "main");
    put(person, "two.txt", "2\n");
    git(person, "add", "-A");
    git(person, "commit", "-qm", "two");
    git(person, "push", "-q", "origin", "HEAD:refs/heads/two");
    git(person, "checkout", "-q", "main");
    git(person, "merge", "-q", "--squash", "origin/one");
    git(person, "commit", "-qm", "one");
    push(person);
    forgetRemotes();
    const r = await findMerged(cupola, [
      { change: "c-one", ref: "one" },
      { change: "c-two", ref: "two" },
    ]);
    expect(r.map((m) => m.change)).toEqual(["c-one"]);
  });
});

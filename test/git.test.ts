import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fetchBranches, forgetRemotes, git } from "../src/git.js";

/** A repository whose origin is reached over an ssh that never answers. */
function stalledRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "cupola-git-"));
  execFileSync("git", ["init", "-q", dir]);
  execFileSync("git", ["-C", dir, "remote", "add", "origin", "ssh://stall.invalid/x.git"]);
  return dir;
}

describe("git on a stalled remote", () => {
  let saved: string | undefined;
  beforeEach(() => {
    saved = process.env.GIT_SSH_COMMAND;
    process.env.GIT_SSH_COMMAND = "sleep 2 #";
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.GIT_SSH_COMMAND;
    else process.env.GIT_SSH_COMMAND = saved;
  });

  it("stops at the given limit and, without retry, tries only once", async () => {
    const dir = stalledRepo();
    await expect(
      git(dir, ["fetch", "--quiet", "origin"], { timeoutMs: 200, retry: false }),
    ).rejects.toThrow(/^git fetch did not answer within 0\.2s; /);
  });

  it("tries once more by default", async () => {
    const dir = stalledRepo();
    await expect(git(dir, ["fetch", "--quiet", "origin"], { timeoutMs: 200 })).rejects.toThrow(
      /^git fetch did not answer within 0\.2s twice; /,
    );
  });
});

describe("git on a stalled remote, its transport", () => {
  let saved: string | undefined;
  beforeEach(() => {
    saved = process.env.GIT_SSH_COMMAND;
    process.env.GIT_SSH_COMMAND = "sleep 7.31 #";
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.GIT_SSH_COMMAND;
    else process.env.GIT_SSH_COMMAND = saved;
  });

  it("is stopped with git, so no ssh is left connected", async () => {
    const dir = stalledRepo();
    await expect(
      git(dir, ["fetch", "--quiet", "origin"], { timeoutMs: 300, retry: false }),
    ).rejects.toThrow(/did not answer/);
    await new Promise((r) => setTimeout(r, 100));
    const left = spawnSync("pgrep", ["-xf", "sleep 7.31"], { encoding: "utf8" }).stdout.trim();
    expect(left).toBe("");
  });
});

describe("questions to origin within one command", () => {
  function withOrigin(): { dir: string; origin: string } {
    const root = mkdtempSync(join(tmpdir(), "cupola-git-"));
    const origin = join(root, "origin.git");
    const dir = join(root, "work");
    execFileSync("git", ["init", "-q", "--bare", origin]);
    execFileSync("git", ["init", "-q", "-b", "main", dir]);
    execFileSync("git", ["-C", dir, "commit", "-q", "--allow-empty", "-m", "x"], {
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@t",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@t",
      },
    });
    execFileSync("git", ["-C", dir, "remote", "add", "origin", origin]);
    for (const b of ["main", "cupola/a-one", "cupola/a-two", "epic/a"]) {
      execFileSync("git", ["-C", dir, "push", "-q", "origin", `HEAD:refs/heads/${b}`]);
    }
    return { dir, origin };
  }

  it("lists origin's branches once and answers each question from that list", async () => {
    forgetRemotes();
    const { dir, origin } = withOrigin();
    await expect(
      git(dir, ["ls-remote", "--exit-code", "--heads", "origin", "refs/heads/epic/a"]),
    ).resolves.toMatch(/\trefs\/heads\/epic\/a$/);
    // Gone from origin behind the command's back: the command still answers from its list.
    execFileSync("git", ["-C", origin, "branch", "-D", "epic/a"]);
    await expect(
      git(dir, ["ls-remote", "--exit-code", "--heads", "origin", "refs/heads/epic/a"]),
    ).resolves.toMatch(/epic\/a/);
    const glob = await git(dir, ["ls-remote", "--heads", "origin", "refs/heads/cupola/a-*"]);
    expect(glob.split("\n").map((l) => l.split("\t")[1])).toEqual([
      "refs/heads/cupola/a-one",
      "refs/heads/cupola/a-two",
    ]);
    await expect(
      git(dir, ["ls-remote", "--exit-code", "--heads", "origin", "refs/heads/nope"]),
    ).rejects.toMatchObject({ code: 2 });
    // A new command asks origin again.
    forgetRemotes();
    await expect(
      git(dir, ["ls-remote", "--exit-code", "--heads", "origin", "refs/heads/epic/a"]),
    ).rejects.toMatchObject({ code: 2 });
  });

  it("asks again after a push", async () => {
    forgetRemotes();
    const { dir } = withOrigin();
    await expect(
      git(dir, ["ls-remote", "--exit-code", "--heads", "origin", "refs/heads/new"]),
    ).rejects.toMatchObject({ code: 2 });
    await git(dir, ["push", "--quiet", "origin", "HEAD:refs/heads/new"]);
    await expect(
      git(dir, ["ls-remote", "--exit-code", "--heads", "origin", "refs/heads/new"]),
    ).resolves.toMatch(/refs\/heads\/new$/);
  });

  it("fetches many branches in one network call, and each branch once", async () => {
    forgetRemotes();
    const { dir } = withOrigin();
    // A git on the PATH that counts how often a command talks to origin.
    const bin = mkdtempSync(join(tmpdir(), "cupola-bin-"));
    const count = join(bin, "count.log");
    const real = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
    writeFileSync(
      join(bin, "git"),
      `#!/bin/sh\ncase "$1" in fetch|ls-remote|push) echo "$1" >> ${count};; esac\nexec ${real} "$@"\n`,
    );
    chmodSync(join(bin, "git"), 0o755);
    const saved = process.env.PATH;
    process.env.PATH = `${bin}:${saved}`;
    try {
      writeFileSync(count, "");
      const got = await fetchBranches(dir, [
        "main",
        "cupola/a-one",
        "cupola/a-two",
        "epic/a",
        "nope",
      ]);
      expect([...got].sort()).toEqual(["cupola/a-one", "cupola/a-two", "epic/a", "main"]);
      // Asking again, one branch at a time, costs origin nothing more.
      await fetchBranches(dir, ["epic/a"]);
      await fetchBranches(dir, ["nope"]);
      const calls = readFileSync(count, "utf8").trim().split("\n");
      expect(calls.filter((c) => c === "ls-remote")).toHaveLength(1);
      expect(calls.filter((c) => c === "fetch")).toHaveLength(1);
      await expect(git(dir, ["rev-parse", "refs/remotes/origin/epic/a"])).resolves.toMatch(
        /^[0-9a-f]{40}$/,
      );
    } finally {
      process.env.PATH = saved;
    }
  });
});

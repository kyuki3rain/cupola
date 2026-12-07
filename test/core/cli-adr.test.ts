import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CORE_GROUP } from "../../src/core/cli.js";
import { forgetRemotes } from "../../src/git.js";
import { main } from "../../src/main.js";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

async function core(cwd: string, argv: string[], stdin?: unknown) {
  forgetRemotes();
  const out: string[] = [];
  const code = await main([CORE_GROUP, ...argv], {
    out: (l) => out.push(l),
    err: () => {},
    cwd,
    env: {},
    ...(stdin === undefined ? {} : { stdin: async () => JSON.stringify(stdin) }),
  });
  return { code, out: out.join("\n") };
}

describe("cupola core adr pending", () => {
  it("lists a departure until an ADR on any branch names its message", async () => {
    const base = mkdtempSync(join(tmpdir(), "cupola-adr-"));
    const remote = join(base, "origin.git");
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
    const dir = join(base, "hub");
    execFileSync("git", ["clone", "-q", remote, dir], { stdio: "ignore" });
    git(dir, "config", "user.email", "t@example.test");
    git(dir, "config", "user.name", "t");
    git(dir, "commit", "-q", "--allow-empty", "-m", "init");
    git(dir, "branch", "-M", "main");

    const about = { kind: "project" };
    await core(dir, ["append"], {
      kind: "message.opened",
      about,
      id: "q1",
      messageKind: "question",
      text: "which?",
      blocking: true,
      options: [{ key: "a" }, { key: "b" }],
      recommendation: "a",
    });
    await core(dir, ["append", "--by", "alice"], {
      kind: "choice.made",
      about,
      message: "q1",
      option: "b",
      why: "we always do b",
    });
    const before = JSON.parse((await core(dir, ["adr", "pending", "--json"])).out);
    expect(before.adr).toBe(".cupola/adr");
    expect(before.pending).toMatchObject([{ message: "q1", chosen: "b", why: "we always do b" }]);

    // The ADR waits in its own change: not in the working tree of the default branch.
    git(dir, "checkout", "-q", "-b", "adr-keep-b");
    mkdirSync(join(dir, ".cupola/adr"), { recursive: true });
    writeFileSync(join(dir, ".cupola/adr/keep-b.md"), "---\nkind: adr\nfrom: message q1\n---\n");
    git(dir, "add", ".");
    git(dir, "commit", "-q", "-m", "adr: keep-b");
    git(dir, "checkout", "-q", "main");
    const after = await core(dir, ["adr", "pending"]);
    expect(after.out).toBe("No choice is waiting for an ADR.");
  });
});

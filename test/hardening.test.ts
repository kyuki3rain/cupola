import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigError, parseConfig } from "../src/config.js";
import { printable, terminalIo } from "../src/io.js";
import { main } from "../src/main.js";
import { assertInsideRepository, writeInside } from "../src/safe-write.js";
import { readBlock } from "../src/spec.js";
import { fsTree } from "../src/tree.js";
import { findSpecDocument } from "../src/work.js";

const base = {
  version: 1,
  language: "en",
  hub: "acme/app",
  components: [{ name: "api", role: "API" }],
  host: { kind: "github" },
  tracker: { kind: "files" },
  engine: { kind: "cc-sdd" },
  review: { reviewer: "subagent" },
};

function problems(value: unknown): string[] {
  try {
    parseConfig(JSON.stringify(value));
  } catch (error) {
    if (error instanceof ConfigError) return error.problems;
    throw error;
  }
  return [];
}

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), "cupola-hardening-"));
  execFileSync("git", ["init", "-q", dir]);
  execFileSync("git", ["remote", "add", "origin", "git@github.com:Acme/app.git"], { cwd: dir });
  return dir;
}

/** cc-sdd as it writes its files, without running npx. */
async function fakeEngine(language: string) {
  return [
    {
      path: ".claude/skills/kiro-impl/SKILL.md",
      content: "---\nname: kiro-impl\ndisable-model-invocation: true\n---\n\n# kiro-impl\n",
    },
    {
      path: ".claude/skills/kiro-discovery/SKILL.md",
      content: "---\nname: kiro-discovery\ndisable-model-invocation: true\n---\n",
    },
    {
      path: ".kiro/settings/templates/specs/design.md",
      content: `# Design (${language})\n\n## Architecture\n`,
    },
    { path: ".kiro/settings/templates/specs/requirements.md", content: "# Requirements\n" },
  ];
}

async function cupola(cwd: string, ...argv: string[]) {
  const out: string[] = [];
  const code = await main([...argv, "--json"], {
    out: (l) => out.push(l),
    err: (l) => out.push(l),
    cwd,
    env: {},
    engine: fakeEngine,
  });
  return { code, out: out.join("\n") };
}

describe("a write into the repository", () => {
  it("is refused through a link that leads out of it, as a file or as a directory", async () => {
    const root = mkdtempSync(join(tmpdir(), "cupola-hardening-"));
    const outside = mkdtempSync(join(tmpdir(), "cupola-outside-"));
    symlinkSync(join(outside, "missing.md"), join(root, "dangling.md"));
    symlinkSync(outside, join(root, "out"));
    await expect(writeInside(root, "dangling.md", "x")).rejects.toThrow(/symbolic link/);
    await expect(writeInside(root, "out/deep/file.md", "x")).rejects.toThrow(/outside/);
    expect(() => assertInsideRepository(root, "../elsewhere.md")).toThrow(/outside/);
    expect(existsSync(join(outside, "missing.md"))).toBe(false);
    expect(existsSync(join(outside, "deep"))).toBe(false);
    // An ordinary path is written, its directories made.
    await writeInside(root, "a/b/c.md", "x");
    expect(existsSync(join(root, "a", "b", "c.md"))).toBe(true);
  });

  it("goes through a repository reached by a link, a link that stays inside, and a worktree elsewhere", async () => {
    const dir = repo();
    // The repository reached through a link to it.
    const via = join(mkdtempSync(join(tmpdir(), "cupola-via-")), "app");
    symlinkSync(dir, via);
    await writeInside(via, ".cupola/runs/a/record.json", "{}");
    expect(existsSync(join(dir, ".cupola", "runs", "a", "record.json"))).toBe(true);
    // A directory linked to another inside the repository.
    mkdirSync(join(dir, "real-docs"));
    symlinkSync(join(dir, "real-docs"), join(dir, "docs"));
    await writeInside(dir, "docs/x.md", "x");
    expect(existsSync(join(dir, "real-docs", "x.md"))).toBe(true);
    // A worktree outside the main checkout's directory is a repository root of its own.
    execFileSync(
      "git",
      [
        "-c",
        "user.email=a@example.com",
        "-c",
        "user.name=A",
        "commit",
        "-q",
        "--allow-empty",
        "-m",
        "x",
      ],
      { cwd: dir },
    );
    const wt = join(mkdtempSync(join(tmpdir(), "cupola-wt-")), "app.worktrees", "a");
    execFileSync("git", ["worktree", "add", "-q", "-b", "cupola/a", wt], { cwd: dir });
    await writeInside(wt, ".cupola/runs/a/record.json", "{}");
    expect(existsSync(join(wt, ".cupola", "runs", "a", "record.json"))).toBe(true);
  });

  it("says so when the repository itself is gone", () => {
    const gone = join(tmpdir(), "cupola-gone-does-not-exist");
    expect(() => assertInsideRepository(gone, "a.md")).toThrow(/cannot be resolved \(ENOENT\)/);
  });

  it("is refused by setup claude for the project's settings behind a link, not for the user's", async () => {
    const dir = repo();
    const home = mkdtempSync(join(tmpdir(), "cupola-home-"));
    const outside = mkdtempSync(join(tmpdir(), "cupola-outside-"));
    symlinkSync(outside, join(dir, ".claude"));
    const out: string[] = [];
    const code = await main(["setup", "claude", "--apply", "--json"], {
      out: (l) => out.push(l),
      err: (l) => out.push(l),
      cwd: dir,
      env: { HOME: home },
    });
    expect(code).toBe(1);
    expect(out.join("\n")).toMatch(/outside the repository/);
    expect(existsSync(join(outside, "settings.json"))).toBe(false);
    const user = await main(["setup", "claude", "--apply", "--scope", "user", "--json"], {
      out: () => {},
      err: () => {},
      cwd: dir,
      env: { HOME: home },
    });
    expect(user).toBe(0);
    expect(existsSync(join(home, ".claude", "settings.json"))).toBe(true);
  });

  it("is refused by cupola update when a skill is a committed link to a file outside", async () => {
    const dir = repo();
    expect(await cupola(dir, "init")).toMatchObject({ code: 0 });
    const outside = mkdtempSync(join(tmpdir(), "cupola-outside-"));
    const skill = join(dir, ".claude", "skills", "cupola-review", "SKILL.md");
    rmSync(skill);
    symlinkSync(join(outside, "SKILL.md"), skill);
    const { code, out } = await cupola(dir, "update");
    expect(code).not.toBe(0);
    expect(out).toMatch(/symbolic link/);
    expect(existsSync(join(outside, "SKILL.md"))).toBe(false);
  });
});

describe("a repository slug", () => {
  it("cannot name the hub, its parent, git's directory, or an option", () => {
    for (const slug of ["acme/..", "acme/.", "../app", "acme/.git", "acme/-x", "-acme/app"]) {
      expect(problems({ ...base, hub: slug }), slug).not.toEqual([]);
      expect(
        problems({ ...base, components: [{ name: "api", repo: slug, role: "API" }] }),
        slug,
      ).not.toEqual([]);
    }
    for (const slug of ["acme/app.git", "acme/my.app", "acme/.github"]) {
      expect(problems({ ...base, hub: slug }), slug).toEqual([]);
    }
  });
});

describe("test reports", () => {
  it("are globs inside the repository", () => {
    for (const glob of ["../../**/*.xml", "/tmp/*.xml", "reports/../../x.xml", "C:/x.xml"]) {
      expect(problems({ ...base, verification: { test_reports: [glob] } }), glob).not.toEqual([]);
    }
    expect(problems({ ...base, verification: { test_reports: ["reports/**/*.xml"] } })).toEqual([]);
  });
});

describe("an epic named by a work item", () => {
  it("is a work id in a spec's cupola block", () => {
    const raw = (epic: string) =>
      JSON.stringify({ cupola: { method: 1, epic, component: "api", contracts: {} } });
    expect(() => readBlock("spec.json", raw("../../x"))).toThrow(/epic: must be a work id/);
    expect(readBlock("spec.json", raw("shared-lists"))?.epic).toBe("shared-lists");
  });

  it("is a work id in a fix spec's document", async () => {
    const root = mkdtempSync(join(tmpdir(), "cupola-hardening-"));
    mkdirSync(join(root, ".cupola", "specs"), { recursive: true });
    writeFileSync(
      join(root, ".cupola", "specs", "api-typo.md"),
      "---\nkind: fix-spec\nmethod: 1\nid: api-typo\ncomponent: api\nepic: ../../x\n---\n",
    );
    await expect(
      findSpecDocument(fsTree(root), parseConfig(JSON.stringify(base)), "api-typo"),
    ).rejects.toThrow(/epic "..\/..\/x" is not a work id/);
  });

  it("is checked by epic sync and an epic branch's worktree before anything is built from it", async () => {
    const dir = repo();
    expect(await cupola(dir, "init")).toMatchObject({ code: 0 });
    for (const argv of [
      ["epic", "sync", "../x"],
      ["worktree", "../x", "--epic-branch"],
    ]) {
      const { code, out } = await cupola(dir, ...argv);
      expect(code, argv.join(" ")).not.toBe(0);
      expect(out).toMatch(/is not a work id/);
    }
  });
});

describe("text printed for a person", () => {
  it("loses control characters, and JSON is printed as it is", async () => {
    const shown: string[] = [];
    const io = { out: (l: string) => shown.push(l), err: (l: string) => shown.push(l), cwd: "/" };
    terminalIo(io).out("one\x1b[2J\n\ttwo\r");
    expect(shown).toEqual(["one\n\ttwo"]);
    const dir = repo();
    await cupola(dir, "init");
    const json: string[] = [];
    await main(["status", "x\x1b[2J", "--json"], { ...io, out: (l) => json.push(l), cwd: dir });
    expect(json.join("")).toContain("\\u001b[2J");
  });
});

describe("a comment shown in the terminal", () => {
  it("loses escape sequences and control characters, but keeps tabs", () => {
    expect(printable("a\x1b[2J\x1b[31mred\x1b[0m\tb")).toBe("ared\tb");
    expect(printable("x\x1b]0;title\x07y\x1b]8;;u\x1b\\z")).toBe("xyz");
    expect(printable("c\rd\x00e\x9bf\x7fg\x1bch")).toBe("cdefgh");
  });
});

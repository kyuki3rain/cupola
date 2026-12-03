import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CLAUDE_ASK, CLAUDE_DENY } from "../src/commands/setup.js";
import { main } from "../src/main.js";

function repo(config?: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), "cupola-test-"));
  execFileSync("git", ["init", "-q"], { cwd: dir });
  if (config !== undefined) {
    mkdirSync(join(dir, ".cupola"));
    writeFileSync(join(dir, ".cupola", "config.json"), JSON.stringify(config));
  }
  return dir;
}

async function run(argv: string[], cwd: string) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(argv, {
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    cwd,
    env: { HOME: mkdtempSync(join(tmpdir(), "cupola-home-")) },
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

const valid = {
  version: 1,
  language: "en",
  hub: "acme/app",
  components: [{ name: "app", role: "The application" }],
  host: { kind: "github" },
  tracker: { kind: "files" },
  engine: { kind: "cc-sdd" },
  review: { reviewer: "subagent" },
};

describe("cupola doctor", () => {
  it("reports a valid configuration with resolved components", async () => {
    const result = await run(["doctor", "--json"], repo(valid));
    expect(result.code).toBe(0);
    expect(JSON.parse(result.out)).toEqual({
      ok: true,
      problems: [],
      pending: [],
      warnings: [
        'verification.test_reports is empty: `cupola trace` finds tagged tests but shows no results; list where the test run writes JUnit XML (`node --test --test-reporter=junit --test-reporter-destination=reports/junit.xml`, vitest\'s `--reporter=junit`), e.g. ["reports/*.xml"]',
        "the spec engine is not installed: `cupola update` installs cc-sdd 3.1.0 (en)",
        "no .kiro/steering/operations.md: compatibility, exposure, and unacceptable failures fall back to the safe side",
        "no e2e environment runs app: its work is verified only by tests that run without the platform, and a requirement verified `e2e` blocks; `cupola-e2e-setup app` builds one",
        `Claude Code lacks Bash(npx @kyuki3rain/cupola *), Bash(cupola *), Bash(git *), CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS, ${CLAUDE_DENY.length} permissions.deny rules, ${CLAUDE_ASK.length} permissions.ask rules: \`cupola setup claude\``,
      ],
      components: [
        { name: "app", role: "The application", repo: "acme/app", path: ".", checkout: "." },
      ],
      paths: {
        epics: ".cupola/epics",
        runbooks: ".cupola/runbooks",
        adr: ".cupola/adr",
        acceptance: ".cupola/acceptance",
        behavior: ".cupola/behavior",
      },
    });
  });

  it("reports a place of Cupola's documents that .gitignore keeps out of commits", async () => {
    const dir = repo(valid);
    writeFileSync(
      join(dir, ".gitignore"),
      ".cupola/*\n!.cupola/config.json\n!.cupola/manifest.json\n",
    );
    const { problems } = JSON.parse((await run(["doctor", "--json"], dir)).out);
    expect(problems).toContain(
      ".cupola/epics/ is ignored by .gitignore: add `!.cupola/epics/` so its documents can be committed",
    );
    expect(problems.filter((p: string) => p.includes("is ignored"))).toHaveLength(6);
  });

  it("reports the paths the configuration moves, and refuses one outside the repository", async () => {
    const moved = { ...valid, paths: { epics: "docs/epics/", adr: "docs/decisions" } };
    expect(JSON.parse((await run(["doctor", "--json"], repo(moved))).out).paths).toMatchObject({
      epics: "docs/epics",
      adr: "docs/decisions",
      runbooks: ".cupola/runbooks",
    });
    const outside = await run(
      ["doctor", "--json"],
      repo({ ...valid, paths: { epics: "../epics" } }),
    );
    const overlap = await run(
      ["doctor", "--json"],
      repo({ ...valid, paths: { epics: "docs", adr: "docs/adr", runbooks: ".cupola/work/rb" } }),
    );
    expect(JSON.parse(overlap.out).problems).toEqual([
      "paths.runbooks: overlaps .cupola/work: each place holds its own documents",
      "paths.adr: overlaps paths.epics: each place holds its own documents",
    ]);
    const system = await run(
      ["doctor", "--json"],
      repo({ ...valid, components: [{ name: "system", role: "All of it" }] }),
    );
    expect(JSON.parse(system.out).problems).toEqual([
      "components.0.name: system is the catalog's level of the whole, not a component",
    ]);
    expect(outside.code).toBe(1);
    expect(JSON.parse(outside.out).problems).toEqual([
      "paths.epics: must be a relative path inside the repository",
    ]);
  });

  it("says nothing of e2e once an environment of the profile runs the component", async () => {
    const dir = repo(valid);
    mkdirSync(join(dir, ".kiro", "steering"), { recursive: true });
    writeFileSync(
      join(dir, ".kiro", "steering", "e2e.md"),
      "---\nkind: e2e\nmethod: 1\ncomponents: [app]\n---\n\n<!-- precise layer -->\n\n### app.local\n- kind: emulator\n",
    );
    const result = await run(["doctor", "--json"], dir);
    expect(JSON.parse(result.out).warnings).not.toEqual(
      expect.arrayContaining([expect.stringMatching(/e2e environment/)]),
    );
  });

  it("is a problem when .gitignore keeps the configuration out of commits", async () => {
    const dir = repo(valid);
    writeFileSync(join(dir, ".gitignore"), "*.json\n");
    const result = await run(["doctor", "--json"], dir);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.out).problems).toEqual([
      expect.stringMatching(
        /^\.cupola\/config\.json is ignored by \.gitignore: add `!\.cupola\/config\.json`/,
      ),
      expect.stringMatching(/^\.cupola\/manifest\.json is ignored/),
    ]);
  });

  it("fails when the configuration is missing, pointing to init", async () => {
    const result = await run(["doctor"], repo());
    expect(result.code).toBe(1);
    expect(result.err).toMatch(/not found.*cupola init/);
  });

  it("lists every problem of an invalid configuration", async () => {
    const result = await run(["doctor", "--json"], repo({ ...valid, version: 2, hub: "nope" }));
    expect(result.code).toBe(1);
    expect(JSON.parse(result.out).problems).toHaveLength(2);
  });
});

describe("cupola", () => {
  it("rejects an unknown command", async () => {
    const result = await run(["frobnicate"], process.cwd());
    expect(result.code).toBe(1);
    expect(result.err).toMatch(/Unknown command: frobnicate/);
  });

  it("prints its version", async () => {
    const result = await run(["--version"], process.cwd());
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    expect(result.out).toBe(pkg.version);
  });
});

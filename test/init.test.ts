import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  CLAUDE_ALLOW,
  CLAUDE_ASK,
  CLAUDE_DENY,
  claudeDeny,
  claudeItems,
} from "../src/commands/setup.js";
import { main } from "../src/main.js";

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), "cupola-init-"));
  execFileSync("git", ["init", "-q", dir]);
  execFileSync("git", ["remote", "add", "origin", "git@gitlab.example:acme/shop.git"], {
    cwd: dir,
  });
  return dir;
}

function write(dir: string, path: string, text: string) {
  mkdirSync(join(dir, path, ".."), { recursive: true });
  writeFileSync(join(dir, path), text);
}

async function cupola(cwd: string, ...argv: string[]) {
  const out: string[] = [];
  const text = argv.includes("--text");
  const code = await main([...argv.filter((a) => a !== "--text"), ...(text ? [] : ["--json"])], {
    out: (l) => out.push(l),
    err: () => {},
    cwd,
    env: {},
    engine: async (language: string) => [
      {
        path: ".claude/skills/kiro-impl/SKILL.md",
        content: "---\nname: kiro-impl\ndisable-model-invocation: true\n---\n",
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
    ],
  });
  return { code, json: text ? undefined : JSON.parse(out.join("\n")), out: out.join("\n") };
}

describe("init", () => {
  it("takes the whole repository as one component and points to the dialogue, whatever the layout", async () => {
    const dir = repo();
    write(dir, "package.json", JSON.stringify({ workspaces: ["apps/*"] }));
    write(dir, "apps/web/package.json", "{}");
    const { code, json } = await cupola(dir, "init");
    expect(code).toBe(0);
    const config = JSON.parse(readFileSync(join(dir, ".cupola", "config.json"), "utf8"));
    expect(config.hub).toBe("acme/shop");
    expect(config.components).toHaveLength(1);
    expect(json.next).toMatch(/cupola-init/);
  });

  it("says to commit what it wrote, so that everyone has the same skills", async () => {
    const dir = repo();
    const { out } = await cupola(dir, "init", "--text");
    expect(out).toMatch(/^Commit these .* so everyone has the same skills\.$/m);
  });
});

describe("init --config-file", () => {
  it("writes the configuration the dialogue agreed, components in other repositories included", async () => {
    const dir = repo();
    const config = {
      version: 1,
      language: "en",
      hub: "acme/shop",
      components: [
        { name: "api", path: "api", role: "HTTP API" },
        { name: "web", repo: "acme/shop-web", role: "The storefront" },
      ],
      host: { kind: "github" },
      tracker: { kind: "files" },
    };
    write(dir, "proposal.json", JSON.stringify(config));
    const { code } = await cupola(dir, "init", "--config-file", "proposal.json");
    expect(code).toBe(0);
    expect(JSON.parse(readFileSync(join(dir, ".cupola", "config.json"), "utf8"))).toEqual(config);
  });

  it("refuses other flags beside it", async () => {
    const dir = repo();
    write(dir, "proposal.json", "{}");
    const { code } = await cupola(dir, "init", "--config-file", "proposal.json", "--hub", "a/b");
    expect(code).toBe(1);
  });

  it("refuses a configuration Cupola would not read", async () => {
    const dir = repo();
    write(dir, "proposal.json", JSON.stringify({ version: 1, hub: "nope" }));
    const { code } = await cupola(dir, "init", "--config-file", "proposal.json");
    expect(code).toBe(1);
    expect(() => readFileSync(join(dir, ".cupola", "config.json"))).toThrow();
  });
});

describe("setup claude", () => {
  it("lists the permissions and limits to set across every settings file, and sets them only with --apply", async () => {
    const dir = repo();
    const home = mkdtempSync(join(tmpdir(), "cupola-home-"));
    write(
      home,
      ".claude/settings.json",
      JSON.stringify({ permissions: { allow: ["Bash(git *)"], deny: ["Bash(git config *)"] } }),
    );
    write(
      dir,
      ".claude/settings.json",
      JSON.stringify({ model: "x", permissions: { deny: ["Bash(rm -rf *)"] } }),
    );
    const run = async (...argv: string[]) => {
      const out: string[] = [];
      await main(["setup", "claude", ...argv, "--json"], {
        out: (l) => out.push(l),
        err: () => {},
        cwd: dir,
        env: { HOME: home },
      });
      return (JSON.parse(out.join("\n")).items as { id: string; state: string }[]).map(
        (i) => `${i.state} ${i.id}`,
      );
    };
    const notDenied = CLAUDE_DENY.filter((r) => r !== "Bash(git config *)");
    expect(await run()).toEqual([
      "todo permission Bash(npx @kyuki3rain/cupola *)",
      "todo permission Bash(cupola *)",
      "ok permission Bash(git *)",
      ...CLAUDE_DENY.map((r) => `${r === "Bash(git config *)" ? "ok" : "todo"} deny ${r}`),
      ...CLAUDE_ASK.map((r) => `todo ask ${r}`),
      "ok limit CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH",
      "todo limit CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS",
      "manual permissions of the project's own commands",
    ]);
    await run("--apply");
    // Added to what the file has; a rule the user's settings have already is not repeated.
    expect(JSON.parse(readFileSync(join(dir, ".claude", "settings.json"), "utf8"))).toEqual({
      model: "x",
      permissions: {
        deny: ["Bash(rm -rf *)", ...notDenied],
        allow: ["Bash(npx @kyuki3rain/cupola *)", "Bash(cupola *)"],
        ask: CLAUDE_ASK,
      },
      env: { CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS: "100" },
    });
    expect((await run()).filter((l) => l.startsWith("todo"))).toEqual([]);
    // A settings file Cupola cannot read is never written over.
    write(dir, ".claude/settings.json", "{bad");
    expect(await run()).toContain("manual settings project");
    const out: string[] = [];
    const code = await main(["setup", "claude", "--apply", "--json"], {
      out: (l) => out.push(l),
      err: (l) => out.push(l),
      cwd: dir,
      env: { HOME: home },
    });
    expect(code).toBe(1);
    expect(readFileSync(join(dir, ".claude", "settings.json"), "utf8")).toBe("{bad");
    write(
      dir,
      ".claude/settings.json",
      JSON.stringify({
        permissions: {
          allow: ["Bash(npx @kyuki3rain/cupola *)", "Bash(cupola *)"],
          deny: notDenied,
          ask: CLAUDE_ASK,
        },
        env: { CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS: "100" },
      }),
    );
    // A higher cap wanted is set again.
    expect(await run("--subagents", "200")).toContain(
      "todo limit CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS",
    );
    // A deny list that is not an array is not read either.
    write(dir, ".claude/settings.json", JSON.stringify({ permissions: { deny: "Bash(git *)" } }));
    expect(await run()).toContain("manual settings project");
  });

  it("denies git's ways around the gates and asks before a case is closed, but none of the git the skills run", () => {
    // Claude Code's `*` matches any characters, spaces included.
    const matches = (rule: string, command: string) => {
      const pattern = rule.slice("Bash(".length, -1);
      const re = pattern.split("*").map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
      return new RegExp(`^${re.join(".*")}$`).test(command);
    };
    const denied = (c: string) => CLAUDE_DENY.some((r) => matches(r, c));
    for (const c of [
      "git -c core.sshCommand=x fetch",
      "git -c alias.x='!sh' x",
      "git config core.sshCommand x",
      "git -C ../api config core.hooksPath /tmp",
      "git -C ../api -c alias.x='!sh' x",
      "git push --force origin cupola/a",
      "git push -f origin cupola/a",
      "git push origin cupola/a --force-with-lease",
      "git push origin +cupola/a",
      "git push origin main",
      "git push origin HEAD:main",
      "git push origin HEAD:refs/heads/master",
      "git push https://example.com/x.git HEAD",
      "git push git@example.com:x.git HEAD",
      "git -C ../api push -f origin cupola/a",
      "git -C ../api push origin main",
      "git remote add other https://example.com/x.git",
      "git remote set-url origin https://example.com/x.git",
    ])
      expect(denied(c), c).toBe(true);
    for (const c of [
      "git fetch origin",
      "git push origin cupola/a",
      "git push -u origin cupola/a",
      "git push origin --delete cupola/e",
      "git push origin HEAD:refs/heads/epic/e",
      "git -C ../api push origin cupola/a",
      "git -C ../api commit -m 'Read the config file'",
      "git show origin/main:.cupola/epics/e/epic.md",
      "git -C ../api diff origin/main...HEAD",
      "git worktree remove --force ../x",
      "git merge --abort",
      "git ls-remote --heads origin 'refs/heads/epic/*'",
      'git grep -n "@req e#"',
      "git -C ../api commit -c HEAD",
      "git -C ../api commit -m 'Move the config loader'",
      "git -C ../api commit -m 'Explain git config in the README'",
      "git -C ../api commit -m 'Push the main branch first'",
    ])
      expect(denied(c), c).toBe(false);
    // Known false positives: a message that reads like a denied command is denied, and the run
    // rewords it.
    for (const c of [
      "git -C ../api commit -m 'Retry the push to the main queue'",
      "git -C ../api commit -m 'Handle remote add errors'",
      "git -C ../api commit -m 'Set config core.timeout'",
    ])
      expect(denied(c), c).toBe(true);
    for (const c of [
      "git -C ../api config credential.helper '!sh'",
      "git -C ../api config gpg.program x",
      "git -C ../api config diff.external x",
      "git -C ../api config diff.x.textconv x",
      "git -C ../api config filter.x.clean x",
      "git -C ../api config merge.x.driver x",
      "git -C ../api config sequence.editor x",
      "git -C ../api config ssh.variant x",
      "git -C ../api config include.path x",
      "git -C ../api config includeIf.onbranch:x.path y",
      "git -C ../api config set core.editor x",
      "git -C ../api config --local core.pager x",
      "git --config-env=core.sshCommand=X fetch",
      "git -C ../api --config-env=core.pager=X log",
    ])
      expect(denied(c), c).toBe(true);
    const asked = (c: string) => CLAUDE_ASK.some((r) => matches(r, c));
    expect(asked("cupola case resolve 12 --json")).toBe(true);
    expect(asked("npx @kyuki3rain/cupola case resolve 12 --json")).toBe(true);
    expect(asked("cupola status --json")).toBe(false);
    expect(asked("cupola change open share-api --json")).toBe(false);
  });

  it("writes no permissions when the other settings have every rule already", async () => {
    const dir = repo();
    const home = mkdtempSync(join(tmpdir(), "cupola-home-"));
    write(
      home,
      ".claude/settings.json",
      JSON.stringify({ permissions: { allow: CLAUDE_ALLOW, deny: CLAUDE_DENY, ask: CLAUDE_ASK } }),
    );
    await main(["setup", "claude", "--apply", "--json"], {
      out: () => {},
      err: () => {},
      cwd: dir,
      env: { HOME: home },
    });
    expect(JSON.parse(readFileSync(join(dir, ".claude", "settings.json"), "utf8"))).toEqual({
      env: { CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS: "100" },
    });
  });

  it("denies pushes to origin's default branch as well as to main and master", async () => {
    const dir = repo();
    const home = mkdtempSync(join(tmpdir(), "cupola-home-"));
    execFileSync("git", ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk"], {
      cwd: dir,
    });
    const deny = (await claudeItems(dir, { home, env: {} }))
      .filter((i) => i.id.startsWith("deny "))
      .map((i) => i.id.slice("deny ".length));
    expect(deny).toEqual(claudeDeny("trunk"));
    for (const rule of [
      "Bash(git push * trunk)",
      "Bash(git push *:trunk *)",
      "Bash(git -C * push *refs/heads/trunk)",
      "Bash(git push * main)",
      "Bash(git -C * push *:master)",
    ])
      expect(deny).toContain(rule);
    // main and master are not repeated when one of them is the default branch.
    expect(claudeDeny("main")).toEqual(CLAUDE_DENY);
  });

  it("reads a limit as Claude Code does: local over project over user, and says when it is not a number", async () => {
    const dir = repo();
    const home = mkdtempSync(join(tmpdir(), "cupola-home-"));
    const key = "CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH";
    write(dir, ".claude/settings.json", JSON.stringify({ env: { [key]: "3" } }));
    write(dir, ".claude/settings.local.json", JSON.stringify({ env: { [key]: "1" } }));
    const items = await claudeItems(dir, { home, env: {} });
    expect(items.find((i) => i.id === `limit ${key}`)?.state).toBe("todo");
    write(dir, ".claude/settings.local.json", JSON.stringify({ env: { [key]: "deep" } }));
    const again = await claudeItems(dir, { home, env: {} });
    expect(again.find((i) => i.id === `limit ${key}`)).toMatchObject({ state: "manual" });
  });
});

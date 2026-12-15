import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { cloneUrl } from "../src/commands/workspace.js";
import { CC_SDD_VERSION } from "../src/engine/cc-sdd.js";
import { git, MULTI_CONFIG, multiRepo } from "./workspace-fixture.js";

describe("cloneUrl", () => {
  it("keeps the hub's host and form, with another owner/name", () => {
    expect(cloneUrl("git@github.com:acme/acme-project.git", "acme/acme-api")).toBe(
      "git@github.com:acme/acme-api.git",
    );
    expect(cloneUrl("https://github.com/acme/acme-project", "acme/acme-web")).toBe(
      "https://github.com/acme/acme-web",
    );
    expect(cloneUrl("/tmp/x/remotes/acme/acme-project.git", "acme/acme-api")).toBe(
      "/tmp/x/remotes/acme/acme-api.git",
    );
  });
});

describe("a workspace of several repositories", () => {
  it("is set up from the hub, and doctor reports copies of the configuration that differ", async () => {
    const m = multiRepo();
    // Before setup, doctor in the hub says the clones are missing.
    const before = await m.run(m.hub, "doctor");
    expect(before.code).toBe(1);
    // Not cloned yet is pending, not a problem: the setup goes on.
    expect(JSON.parse(before.out).problems).toEqual([]);
    expect(JSON.parse(before.out).pending[0]).toMatch(/acme\/acme-api is not cloned/);

    const setup = await m.cupola(m.hub, "workspace", "setup");
    expect(setup.ok).toBe(true);
    expect(
      (setup.repos as { repo: string; cloned: boolean }[]).map((r) => [r.repo, r.cloned]),
    ).toEqual([
      ["acme/acme-api", true],
      ["acme/acme-web", true],
    ]);
    const api = join(m.hub, "acme-api");
    expect(git(api, "config", "--get", "cupola.repo")).toBe("acme/acme-api");
    expect(git(api, "config", "--get", "cupola.hub")).toBe(m.hub);
    // The clones are not untracked files of the hub.
    expect(git(m.hub, "status", "--porcelain")).toBe("");
    // Again: nothing cloned, nothing broken.
    const again = await m.cupola(m.hub, "workspace", "setup");
    expect((again.repos as { cloned: boolean }[]).every((r) => !r.cloned)).toBe(true);

    const ok = await m.cupola(m.hub, "doctor");
    expect(ok.ok).toBe(true);
    expect(
      (ok.components as { name: string; checkout: string }[]).map((c) => [c.name, c.checkout]),
    ).toEqual([
      ["api", join(m.hub, "acme-api")],
      ["web", join(m.hub, "acme-web")],
    ]);
    // Doctor works from inside a clone too.
    expect((await m.cupola(api, "doctor")).ok).toBe(true);

    // The engine is read as on origin's default branch: a clone on another branch does not hide it.
    const notInstalled = (r: Record<string, unknown>) =>
      (r.warnings as string[]).filter((w) => w.startsWith("acme/acme-api: the spec engine"));
    expect(notInstalled(ok)).toHaveLength(1);
    const seed = join(m.base, "seed", "acme", "acme-api");
    mkdirSync(join(seed, ".claude", "skills", "kiro-impl"), { recursive: true });
    writeFileSync(
      join(seed, ".claude", "skills", "kiro-impl", "SKILL.md"),
      "---\nname: kiro-impl\ndisable-model-invocation: false\n---\n",
    );
    writeFileSync(
      join(seed, ".cupola", "manifest.json"),
      JSON.stringify({ engine: { kind: "cc-sdd", version: CC_SDD_VERSION, language: "en" } }),
    );
    git(seed, "add", ".");
    git(seed, "commit", "-qm", "install the engine");
    git(seed, "push", "-q", "origin", "HEAD:main");
    git(api, "switch", "-qc", "elsewhere");
    expect(notInstalled(await m.cupola(m.hub, "doctor"))).toEqual([]);
    git(api, "switch", "-q", "main");

    // web's copy on origin changes a role: a problem, from anywhere.
    const web = join(m.hub, "acme-web");
    git(web, "config", "user.email", "ana@example.com");
    git(web, "config", "user.name", "Ana");
    const changed = {
      ...MULTI_CONFIG,
      components: [
        MULTI_CONFIG.components[0],
        { name: "web", repo: "acme/acme-web", role: "Web UI" },
      ],
    };
    writeFileSync(join(web, ".cupola", "config.json"), JSON.stringify(changed, null, 2));
    git(web, "commit", "-qam", "edit config");
    git(web, "push", "-q", "origin", "HEAD:main");
    const differs = await m.run(api, "doctor");
    expect(differs.code).toBe(1);
    expect(JSON.parse(differs.out).problems).toEqual([
      "acme/acme-web's .cupola/config.json differs from this one: make the copies the same",
    ]);
    expect(readFileSync(join(m.hub, ".cupola", "config.json"), "utf8")).toContain('"role": "Web"');
  }, 60_000);
});

describe("setting up several repositories, the hub first", () => {
  it("before the hub's setup is merged, reports it and the repositories not cloned as pending, not as problems", async () => {
    const m = multiRepo();
    // The hub's setup is in its working tree, not yet on origin's main.
    const config = readFileSync(join(m.hub, ".cupola", "config.json"), "utf8");
    git(m.hub, "rm", "-rq", ".cupola");
    git(m.hub, "commit", "-qm", "not merged yet");
    git(m.hub, "push", "-q", "origin", "HEAD:main");
    mkdirSync(join(m.hub, ".cupola"));
    writeFileSync(join(m.hub, ".cupola", "config.json"), config);
    const { code, out } = await m.run(m.hub, "doctor");
    expect(code).toBe(1);
    const report = JSON.parse(out);
    expect(report.problems).toEqual([]);
    expect(report.pending).toEqual([
      "acme/acme-project has no .cupola/config.json on origin's main yet: merge the setup there",
      expect.stringMatching(/^acme\/acme-api is not cloned/),
      expect.stringMatching(/^acme\/acme-web is not cloned/),
    ]);
  }, 60_000);

  it("leaves a repository without Cupola pending until the hub's configuration is installed and merged there", async () => {
    const m = multiRepo();
    // acme-api has not been set up for Cupola yet.
    const seed = join(m.base, "seed", "acme", "acme-api");
    git(seed, "rm", "-rq", ".cupola", ".kiro");
    git(seed, "commit", "-qm", "no Cupola yet");
    git(seed, "push", "-q", "origin", "HEAD:main");
    await m.cupola(m.hub, "workspace", "setup");

    // The hub is set up; only acme-api is pending, and nothing is a problem.
    const before = await m.run(m.hub, "doctor");
    expect(before.code).toBe(1);
    const report = JSON.parse(before.out);
    expect(report.ok).toBe(false);
    expect(report.problems).toEqual([]);
    expect(report.pending).toHaveLength(1);
    expect(report.pending[0]).toMatch(
      /^acme\/acme-api has no \.cupola\/config\.json on origin's main yet: install Cupola there with the hub's configuration/,
    );

    // Installed on a branch of acme-api with the hub's configuration, then merged.
    const wt = (await m.cupola(m.hub, "worktree", "setup-acme-api", "--component", "api"))
      .path as string;
    expect(wt.startsWith(join(m.hub, "acme-api.worktrees"))).toBe(true);
    await m.cupola(wt, "init", "--config-file", join(m.hub, ".cupola", "config.json"));
    expect(JSON.parse(readFileSync(join(wt, ".cupola", "config.json"), "utf8"))).toEqual(
      JSON.parse(readFileSync(join(m.hub, ".cupola", "config.json"), "utf8")),
    );
    // ADRs are the hub's: none in a component's repository.
    expect(existsSync(join(wt, ".cupola", "adr"))).toBe(false);
    expect(existsSync(join(wt, ".kiro", "steering", "principles.md"))).toBe(true);
    git(wt, "config", "user.email", "ana@example.com");
    git(wt, "config", "user.name", "Ana");
    git(wt, "add", "-A");
    git(wt, "commit", "-qm", "Set up Cupola");
    git(wt, "push", "-q", "origin", "HEAD:main");

    const after = await m.cupola(m.hub, "doctor");
    expect(after.ok).toBe(true);
    expect(after.pending).toEqual([]);
  }, 60_000);
});

describe("a component's catalog in its own repository", () => {
  it("is checked there for its component, and a system area belongs to the hub", async () => {
    const m = multiRepo();
    await m.cupola(m.hub, "workspace", "setup");
    const web = join(m.hub, "acme-web");
    const area = (component: string) =>
      `---\nkind: behavior-area\nmethod: 1\narea: sharing\ncomponent: ${component}\nsummary: Owners share lists\n---\n\n# Sharing\n\n## What users do here\n\nOwners share lists.\n\n<!-- precise layer -->\n\n### sharing.same-address-shares-once\n\nSharing again gives the existing share.\n\n- origin: catalog catalog-web-sharing\n- verified: none\n- model: shareOnce\n`;
    mkdirSync(join(web, ".cupola/behavior/web"), { recursive: true });
    writeFileSync(join(web, ".cupola/behavior/web", "sharing.md"), area("web"));
    writeFileSync(
      join(web, ".cupola/behavior/web", "sharing.qnt"),
      "module sharing {\n  pure def shareOnce(shares: Set[str], address: str): Set[str] = shares.union(Set(address))\n}\n",
    );
    await m.cupola(web, "trace", "--index");
    expect((await m.cupola(web, "check")).ok).toBe(true);
    expect(((await m.cupola(web, "trace")).entries as { id: string }[]).map((e) => e.id)).toEqual([
      "sharing.same-address-shares-once",
    ]);
    writeFileSync(join(web, ".cupola/behavior/web", "sharing.md"), area("system"));
    expect((await m.run(web, "check")).code).toBe(1);
  }, 60_000);
});

describe("a workspace whose clones have other names", () => {
  it("finds each clone by its origin, and remembers where it is", async () => {
    const m = multiRepo();
    // Cloned before Cupola, under short names; a worktree of one beside it.
    execFileSync(
      "git",
      ["clone", "-q", m.remotes.get("acme/acme-api") as string, join(m.hub, "api")],
      { stdio: "ignore" },
    );
    execFileSync("git", [
      "-C",
      join(m.hub, "api"),
      "worktree",
      "add",
      "-q",
      "--detach",
      join(m.hub, "api-wt"),
    ]);
    const setup = await m.cupola(m.hub, "workspace", "setup");
    expect(
      (setup.repos as { repo: string; dir: string; cloned: boolean }[]).map((r) => [
        r.repo,
        r.dir,
        r.cloned,
      ]),
    ).toEqual([
      ["acme/acme-api", join(m.hub, "api"), false],
      ["acme/acme-web", join(m.hub, "acme-web"), true],
    ]);
    expect((await m.cupola(m.hub, "doctor")).ok).toBe(true);
    expect((await m.cupola(m.hub, "worktree", "share-api", "--component", "api")).path).toBe(
      join(m.hub, "api.worktrees", "share-api"),
    );
    expect((await m.cupola(join(m.hub, "api"), "doctor")).ok).toBe(true);
  }, 60_000);
});

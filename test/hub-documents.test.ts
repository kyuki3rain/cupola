import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseConfig, resolveComponents } from "../src/config.js";
import { git, MULTI_CONFIG, multiRepo } from "./workspace-fixture.js";

/** The project across three repositories, with every document in the hub. */
const HUB_CONFIG = {
  ...MULTI_CONFIG,
  documents: "hub",
  components: [
    { name: "api", repo: "acme/acme-api", role: "API" },
    { name: "web", repo: "acme/acme-web", path: "app", role: "Web" },
  ],
};

const EPIC = (id: string, specs: string) => `---
kind: epic
method: 1
id: ${id}
title: Owners share lists by email
cases: [lists-cannot-be-shared]
compatibility: not-required
specs:
${specs}
---

# Owners share lists by email

<!-- precise layer -->
`;

/** Agrees an epic on the hub's default branch. */
function agree(hub: string, id: string, specs: string) {
  mkdirSync(join(hub, ".cupola/epics", id), { recursive: true });
  writeFileSync(join(hub, ".cupola/epics", id, "epic.md"), EPIC(id, specs));
  git(hub, "add", ".");
  git(hub, "commit", "-qm", `epic: ${id}`);
  git(hub, "push", "-q", "origin", "HEAD:main");
}

function author(path: string) {
  git(path, "config", "user.email", "ana@example.com");
  git(path, "config", "user.name", "Ana");
}

describe("documents in the hub", () => {
  it("keeps each component in the hub, at the place its code is mounted", () => {
    const config = parseConfig(JSON.stringify(HUB_CONFIG));
    expect(resolveComponents(config)).toEqual([
      {
        name: "api",
        role: "API",
        repo: "acme/acme-project",
        path: "acme-api",
        code: { repo: "acme/acme-api", dir: "acme-api", path: "." },
      },
      {
        name: "web",
        role: "Web",
        repo: "acme/acme-project",
        path: "acme-web/app",
        code: { repo: "acme/acme-web", dir: "acme-web", path: "app" },
      },
    ]);
    // The default keeps each repository's documents in it.
    const each = parseConfig(JSON.stringify(MULTI_CONFIG));
    expect(each.documents).toBe("repositories");
    expect(resolveComponents(each)[0]).toEqual({
      name: "api",
      role: "API",
      repo: "acme/acme-api",
      path: ".",
    });
  });

  it("refuses code repositories that would be mounted at one place", () => {
    const at = (components: unknown[]) => () =>
      parseConfig(JSON.stringify({ ...HUB_CONFIG, components }));
    expect(
      at([
        { name: "api", repo: "acme/api", role: "API" },
        { name: "web", repo: "other/api", role: "Web" },
      ]),
    ).toThrow();
    expect(
      at([
        { name: "api", repo: "acme/docs", role: "API" },
        { name: "docs", path: "docs", role: "Docs" },
      ]),
    ).toThrow();
  });

  it("clones the code repositories, and doctor needs nothing of Cupola in them", async () => {
    const m = multiRepo(HUB_CONFIG);
    const before = await m.run(m.hub, "doctor");
    expect(before.code).toBe(1);
    // Not cloned yet is pending, not a problem: the setup goes on.
    expect(JSON.parse(before.out).problems).toEqual([]);
    expect(JSON.parse(before.out).pending[0]).toMatch(/acme\/acme-api is not cloned/);
    const setup = await m.cupola(m.hub, "workspace", "setup");
    expect((setup.repos as { repo: string }[]).map((r) => r.repo)).toEqual([
      "acme/acme-api",
      "acme/acme-web",
    ]);
    expect(git(m.hub, "status", "--porcelain")).toBe("");
    const ok = await m.cupola(m.hub, "doctor");
    expect(ok.problems).toEqual([]);
    // The code comes first, so that the hub's `repo` reads as where the documents are.
    const keys = Object.keys((ok.components as object[])[0] ?? {});
    expect(keys.indexOf("code")).toBeLessThan(keys.indexOf("repo"));
    // Documents are read in the hub; the code where each repository is cloned.
    expect(
      (
        ok.components as {
          name: string;
          path: string;
          checkout: string;
          code: { repo: string; path: string; checkout: string };
        }[]
      ).map((c) => [c.name, c.path, c.checkout, c.code]),
    ).toEqual([
      [
        "api",
        "acme-api",
        ".",
        { repo: "acme/acme-api", dir: "acme-api", path: ".", checkout: join(m.hub, "acme-api") },
      ],
      [
        "web",
        "acme-web/app",
        ".",
        { repo: "acme/acme-web", dir: "acme-web", path: "app", checkout: join(m.hub, "acme-web") },
      ],
    ]);
    // Cupola's files in a code repository are reported: nothing reads them.
    const seed = join(m.base, "seed", "acme", "acme-api");
    mkdirSync(join(seed, ".cupola"));
    writeFileSync(join(seed, ".cupola", "config.json"), "{}\n");
    git(seed, "add", ".");
    git(seed, "commit", "-qm", "stray");
    git(seed, "push", "-q", "origin", "HEAD:main");
    git(join(m.hub, "acme-api"), "fetch", "-q", "origin");
    const stray = await m.cupola(m.hub, "doctor");
    expect(stray.warnings).toContainEqual(
      expect.stringMatching(/^acme\/acme-api has \.cupola on origin's main/),
    );
  }, 60_000);
});

describe("a spec of a component whose code is in another repository", () => {
  it("runs in the hub with its code mounted, and is merged with its code change", async () => {
    const m = multiRepo(HUB_CONFIG);
    await m.cupola(m.hub, "workspace", "setup");
    agree(m.hub, "share", "  - component: api");
    const wt = await m.cupola(m.hub, "worktree", "share-api");
    // The work lives in the hub: its worktree is the hub's.
    const path = wt.path as string;
    expect(path).toBe(join(`${m.hub}.worktrees`, "share-api"));
    // Its code is mounted on the call that makes the worktree: the epic names the spec's component.
    expect(wt.code).toEqual([{ repo: "acme/acme-api", path: join(path, "acme-api") }]);
    author(path);
    expect(await m.cupola(path, "spec", "init", "share-api", "--epic", "share")).toMatchObject({
      component: "api",
      created: true,
    });
    // The spec's documents are the hub's; its code is api's, mounted on the same branch.
    const code = join(path, "acme-api");
    expect(git(path, "ls-files", ".kiro/specs/share-api")).toContain("spec.json");
    expect(git(code, "symbolic-ref", "--short", "HEAD")).toBe("cupola/share-api");
    expect(existsSync(join(code, ".cupola"))).toBe(false);
    expect(git(path, "status", "--porcelain")).toBe("");
    // Found again, with its code.
    expect((await m.cupola(m.hub, "worktree", "share-api")).code).toEqual([
      { repo: "acme/acme-api", path: code },
    ]);

    const next = await m.cupola(path, "run", "next", "share-api");
    expect(next.phase).toBe("acceptance");
    expect((next.given as { code: unknown }).code).toEqual([
      { repo: "acme/acme-api", dir: "acme-api" },
    ]);

    // Opened before any code is written: the hub's change alone.
    writeFileSync(join(m.base, "body.md"), "In progress.\n");
    const args = ["--title", "Share lists", "--body-file", join(m.base, "body.md")];
    const opened = await m.cupola(path, "change", "open", "share-api", ...args);
    expect(opened.code).toEqual([{ repo: "acme/acme-api", change: null }]);
    const api = m.hosts.get("acme/acme-api");
    const hub = m.hosts.get("acme/acme-project");
    expect(api?.changes.size).toBe(0);

    // The tests and code are committed in api's repository; opening again opens its change.
    author(code);
    mkdirSync(join(code, "test"));
    writeFileSync(
      join(code, "test", "share.test.ts"),
      'it("shares a list", () => {}); // @req share#E1\n',
    );
    git(code, "add", ".");
    git(code, "commit", "-qm", "test: share");
    const again = await m.cupola(path, "change", "open", "share-api", ...args);
    const codeChange = api?.changes.get("cupola/share-api");
    expect(codeChange).toMatchObject({ base: "main", draft: true, title: "Share lists" });
    expect(codeChange?.body).toContain('"kind":"code","work":"share-api"');
    expect(codeChange?.body).toContain(hub?.changes.get("cupola/share-api")?.url);
    expect((again.code as { change: { url: string } }[])[0]?.change.url).toBe(codeChange?.url);
    expect(
      git(m.base, "--git-dir", m.remotes.get("acme/acme-api") as string, "branch", "--list"),
    ).toContain("cupola/share-api");

    // The tests in the code repository are traced from the hub.
    const trace = await m.cupola(path, "trace");
    expect(trace.orphans).toEqual([]);
    expect(trace.epicRefs).toEqual([
      {
        ref: "share#E1",
        file: "acme-api/test/share.test.ts",
        line: 1,
        test: "shares a list",
      },
    ]);

    // Checks, review, and draft act on both changes.
    if (hub && api) {
      hub.ci = [{ name: "lint", state: "pass" }];
      api.ci = [{ name: "test", state: "fail" }];
    }
    expect((await m.cupola(path, "change", "checks", "share-api")).state).toBe("fail");
    if (api) api.ci = [{ name: "test", state: "pass" }];
    expect((await m.cupola(path, "change", "checks", "share-api")).state).toBe("pass");
    // The hub's checks not reported yet: the code change's pass is not the work's.
    if (hub) {
      hub.ci = [];
      hub.ciConfigured = true;
    }
    expect((await m.cupola(path, "change", "checks", "share-api")).state).toBe("none");
    // A hub with no CI at all: the code change's checks are the work's.
    if (hub) hub.ciConfigured = false;
    expect((await m.cupola(path, "change", "checks", "share-api")).state).toBe("pass");
    if (hub) hub.ci = [{ name: "lint", state: "pass" }];
    const show = await m.cupola(path, "change", "show", "share-api");
    expect((show.code as { repo: string }[])[0]?.repo).toBe("acme/acme-api");

    const hubChange = hub?.changes.get("cupola/share-api");
    const why = join(path, "..", "why-share-api.md");
    writeFileSync(why, "Dropped by R2.\n");
    // Code merged already takes no rework: a No-Go is refused.
    if (codeChange) codeChange.state = "merged";
    const sentBack = await m.run(path, "change", "draft", "share-api");
    expect(sentBack.code).toBe(1);
    expect(sentBack.out).toContain("is merged already");
    // A close interrupted after the hub's change: the code change is still reached.
    if (codeChange) codeChange.state = "open";
    if (hubChange) hubChange.state = "closed";
    await m.cupola(path, "change", "close", "share-api", "--body-file", why);
    expect(codeChange?.state).toBe("closed");
    if (hubChange) hubChange.state = "open";
    if (codeChange) codeChange.state = "open";

    // Merged in the hub alone, it waits for its code change.
    if (hubChange) hubChange.state = "merged";
    const drafted = await m.cupola(m.hub, "status", "share-api");
    expect(drafted).toMatchObject({ status: "awaiting-acceptance", gate: "acceptance" });
    expect((drafted.next as { text: string }).text).toContain("its code change is still a draft");
    if (codeChange) codeChange.draft = false;
    const waiting = await m.cupola(m.hub, "status", "share-api");
    expect(waiting).toMatchObject({ status: "awaiting-acceptance", gate: "acceptance" });
    expect((waiting.next as { text: string }).text).toContain("merge its code change too");
    const refused = await m.run(m.hub, "worktree", "share-api", "--remove");
    expect(refused.code).toBe(1);
    expect(refused.out).toContain("the code change of acme/acme-api is open");
    // Its code change closed without merging: not done, and nothing of it is removed.
    if (codeChange) codeChange.state = "closed";
    const lost = await m.cupola(m.hub, "status", "share-api");
    expect(lost).toMatchObject({ status: "awaiting-acceptance", gate: "acceptance" });
    expect((lost.next as { text: string }).text).toContain("closed without merging");
    const kept = await m.run(m.hub, "worktree", "share-api", "--remove");
    expect(kept.code).toBe(1);
    expect(kept.out).toContain("was closed without merging");
    expect(existsSync(code)).toBe(true);
    // The code merged and the documents' change closed: the documents have to follow.
    if (codeChange) codeChange.state = "merged";
    if (hubChange) hubChange.state = "closed";
    expect(
      ((await m.cupola(m.hub, "status", "share-api")).next as { text: string }).text,
    ).toContain("but its documents' change was closed");
    if (hubChange) hubChange.state = "merged";
    if (codeChange) codeChange.state = "open";

    // Both merged: done, and the worktree goes with its code, which is removed first.
    if (codeChange) codeChange.state = "merged";
    const codeHead = git(code, "rev-parse", "HEAD");
    if (codeChange) codeChange.head = codeHead;
    if (hubChange) hubChange.head = git(path, "rev-parse", "HEAD");
    expect((await m.cupola(m.hub, "status", "share")).status).toBe("done");
    const removed = await m.cupola(m.hub, "worktree", "share-api", "--remove");
    expect(removed.removed).toBe(path);
    expect(existsSync(path)).toBe(false);
    expect(git(join(m.hub, "acme-api"), "worktree", "list")).not.toContain("share-api");
    expect(git(join(m.hub, "acme-api"), "branch", "--list", "cupola/share-api")).toBe("");
    // Afterwards the hub's main checkout reads the code as merged, though its clone is not pulled.
    git(
      m.base,
      "--git-dir",
      m.remotes.get("acme/acme-api") as string,
      "update-ref",
      "refs/heads/main",
      codeHead,
    );
    const merged = await m.cupola(m.hub, "trace");
    expect((merged.epicRefs as { file: string }[]).map((r) => r.file)).toContain(
      "acme-api/test/share.test.ts",
    );
  }, 90_000);

  it("refuses to remove a worktree whose mounted code has uncommitted changes", async () => {
    const m = multiRepo(HUB_CONFIG);
    await m.cupola(m.hub, "workspace", "setup");
    agree(m.hub, "share", "  - component: api");
    const path = (await m.cupola(m.hub, "worktree", "share-api")).path as string;
    author(path);
    await m.cupola(path, "spec", "init", "share-api", "--epic", "share");
    writeFileSync(join(m.base, "body.md"), "In progress.\n");
    await m.cupola(
      path,
      "change",
      "open",
      "share-api",
      "--title",
      "Share",
      "--body-file",
      join(m.base, "body.md"),
    );
    const change = m.hosts.get("acme/acme-project")?.changes.get("cupola/share-api");
    if (change) change.state = "closed";
    writeFileSync(join(path, "acme-api", "draft.ts"), "unsaved\n");
    const refused = await m.run(m.hub, "worktree", "share-api", "--remove");
    expect(refused.code).toBe(1);
    expect(refused.out).toContain("has uncommitted changes");
    expect(existsSync(join(path, "acme-api", "draft.ts"))).toBe(true);
  }, 60_000);
});

describe("the finish of a spec whose code is in another repository", () => {
  it("writes the system entries in its own hub change, and readies its code change with the hub's description", async () => {
    const m = multiRepo(HUB_CONFIG);
    await m.cupola(m.hub, "workspace", "setup");
    agree(m.hub, "share", "  - component: api");
    const path = (await m.cupola(m.hub, "worktree", "share-api")).path as string;
    author(path);
    await m.cupola(path, "spec", "init", "share-api", "--epic", "share");
    const code = join(path, "acme-api");
    author(code);
    writeFileSync(join(m.base, "body.md"), "In progress.\n");
    await m.cupola(
      path,
      "change",
      "open",
      "share-api",
      "--title",
      "Share lists",
      "--body-file",
      join(m.base, "body.md"),
    );
    for (;;) {
      const next = await m.cupola(path, "run", "next", "share-api");
      if (!next.phase) {
        expect(next.stopped).toBe("acceptance");
        break;
      }
      const given = next.given as { outcome: string; hub?: string };
      // Its epic's own files are in the hub's worktree it runs in: no system change.
      expect(given.hub).toBeUndefined();
      if (next.phase === "impl") {
        writeFileSync(join(code, "share.ts"), "export const share = true;\n");
        git(code, "add", ".");
        git(code, "commit", "-qm", "impl: share");
      }
      if (next.phase === "accept") {
        mkdirSync(join(path, ".cupola/behavior/system"), { recursive: true });
        writeFileSync(join(path, ".cupola/behavior/system", "sharing.md"), "# Sharing\n");
        git(path, "add", ".");
        git(path, "commit", "-qm", "accept: share");
      }
      writeFileSync(
        join(path, given.outcome),
        JSON.stringify({ phase: next.phase, result: "done", note: "ok" }),
      );
      const recorded = await m.cupola(
        path,
        "run",
        "record",
        "share-api",
        "--outcome",
        given.outcome,
      );
      // Once code is committed, it is pushed with each phase and its change is open as a draft,
      // so that its CI runs while the work is reviewed.
      const opened = m.hosts.get("acme/acme-api")?.changes.get("cupola/share-api");
      if (next.phase === "impl") {
        expect(opened).toMatchObject({ draft: true, state: "open" });
        expect(recorded.code).toEqual([opened?.url]);
      }
    }
    writeFileSync(
      join(m.base, "final.md"),
      '<!-- cupola:change {"kind":"spec","work":"share-api","method":1} -->\n## Needs confirmation\n\nMerging this releases epic `share`.\n',
    );
    const finished = await m.cupola(
      path,
      "run",
      "finish",
      "share-api",
      "--body-file",
      join(m.base, "final.md"),
    );
    const hub = m.hosts.get("acme/acme-project")?.changes.get("cupola/share-api");
    const api = m.hosts.get("acme/acme-api")?.changes.get("cupola/share-api");
    expect(finished.system).toBeUndefined();
    expect(finished.code).toEqual([api?.url]);
    expect(finished.note).toContain(`${api?.url}, then ${hub?.url} (merged in this order)`);
    expect(m.hosts.get("acme/acme-project")?.changes.has("cupola/share-system")).toBe(false);
    expect(hub).toMatchObject({ draft: false });
    expect(hub?.body).toContain(
      `## Code\n\nMerged first, each into its own repository:\n\n- acme/acme-api: ${api?.url}`,
    );
    expect(api).toMatchObject({ draft: false, base: "main" });
    expect(api?.body).toContain("Merging this releases epic `share`.");
    // One marker, its own: the hub's description comes without the hub's.
    expect(api?.body.match(/cupola:change/g)).toHaveLength(1);
    // Its code was pushed, and its documents stayed in the hub.
    expect(
      git(
        m.base,
        "--git-dir",
        m.remotes.get("acme/acme-api") as string,
        "ls-tree",
        "-r",
        "--name-only",
        "cupola/share-api",
      ).split("\n"),
    ).toEqual(["README.md", "share.ts"]);
    // At acceptance the code change is named first.
    const g3 = await m.cupola(m.hub, "status", "share-api");
    expect((g3.next as { text: string }).text).toContain(`Its code change goes first: ${api?.url}`);
  }, 120_000);
});

describe("an epic with two specs whose code is in two repositories", () => {
  it("has an epic branch in the hub and in each code repository, and releases them in order", async () => {
    const m = multiRepo(HUB_CONFIG);
    await m.cupola(m.hub, "workspace", "setup");
    agree(m.hub, "share", "  - component: api\n  - component: web\n    after: [api]");
    const branch = await m.cupola(m.hub, "epic", "branch", "share");
    expect(branch.branches).toEqual([
      { repo: "acme/acme-project", created: true },
      { repo: "acme/acme-api", created: true },
      { repo: "acme/acme-web", created: true },
    ]);
    for (const c of ["api", "web"]) {
      const spec = `share-${c}`;
      const path = (await m.cupola(m.hub, "worktree", spec, "--from", "origin/epic/share"))
        .path as string;
      expect(path).toBe(join(`${m.hub}.worktrees`, spec));
      author(path);
      await m.cupola(path, "spec", "init", spec, "--epic", "share");
      const code = join(path, `acme-${c}`);
      // The code starts from its own repository's epic branch.
      expect(git(code, "merge-base", "--is-ancestor", "origin/epic/share", "HEAD")).toBe("");
      author(code);
      writeFileSync(join(code, `${c}.ts`), "export {};\n");
      git(code, "add", ".");
      git(code, "commit", "-qm", c);
      writeFileSync(join(m.base, "body.md"), "In progress.\n");
      await m.cupola(
        path,
        "change",
        "open",
        spec,
        "--title",
        spec,
        "--body-file",
        join(m.base, "body.md"),
      );
      expect(m.hosts.get("acme/acme-project")?.changes.get(`cupola/${spec}`)?.base).toBe(
        "epic/share",
      );
      expect(m.hosts.get(`acme/acme-${c}`)?.changes.get(`cupola/${spec}`)?.base).toBe("epic/share");
      for (const slug of ["acme/acme-project", `acme/acme-${c}`]) {
        const change = m.hosts.get(slug)?.changes.get(`cupola/${spec}`);
        if (change) change.state = "merged";
      }
    }
    // The epic's own worktree mounts each code repository on its epic branch.
    const epicPath = (await m.cupola(m.hub, "worktree", "share", "--epic-branch")).path as string;
    for (const c of ["api", "web"]) {
      expect(git(join(epicPath, `acme-${c}`), "symbolic-ref", "--short", "HEAD")).toBe(
        "epic/share",
      );
    }
    author(epicPath);
    writeFileSync(
      join(m.base, "release.md"),
      '<!-- cupola:change {"kind":"release","work":"share","repo":"acme/acme-project","order":1,"of":1,"method":1} -->\n## Release\n\n- Merge order: **1 of 1** — x.\n',
    );
    const opened = await m.cupola(
      epicPath,
      "change",
      "open",
      "share",
      "--title",
      "Release: share",
      "--body-file",
      join(m.base, "release.md"),
      "--ready",
    );
    expect(
      (opened.releases as { repo: string; order: number }[]).map((r) => [r.repo, r.order]),
    ).toEqual([
      ["acme/acme-api", 1],
      ["acme/acme-web", 2],
      ["acme/acme-project", 3],
    ]);
  }, 90_000);
});

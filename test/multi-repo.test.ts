import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

describe("a spec of a component in another repository", () => {
  it("gets its worktree there, and runs against the hub's agreed epic without committing it", async () => {
    const m = multiRepo();
    await m.cupola(m.hub, "workspace", "setup");
    agree(m.hub, "share", "  - component: api");
    const wt = await m.cupola(m.hub, "worktree", "share-api");
    expect(wt.path).toBe(join(m.hub, "acme-api.worktrees", "share-api"));
    const path = wt.path as string;
    git(path, "config", "user.email", "ana@example.com");
    git(path, "config", "user.name", "Ana");
    expect(await m.cupola(path, "spec", "init", "share-api", "--epic", "share")).toMatchObject({
      component: "api",
      created: true,
    });
    // The hub's epic is there to read, and not part of the component's branch.
    expect(readFileSync(join(path, ".cupola/epics", "share", "epic.md"), "utf8")).toContain(
      "id: share",
    );
    expect(git(path, "ls-files", ".cupola/epics")).toBe("");
    expect(git(path, "status", "--porcelain")).toBe("");
    // Found again from the hub, and from the clone, without naming the component.
    expect((await m.cupola(m.hub, "worktree", "share-api")).path).toBe(path);
    expect((await m.cupola(join(m.hub, "acme-api"), "worktree", "share-api")).path).toBe(path);
    // A spec of a component in another repository is refused here.
    const web = await m.run(path, "spec", "init", "share-web", "--epic", "share");
    expect(web.code).toBe(1);

    const next = await m.cupola(path, "run", "next", "share-api");
    expect(next.phase).toBe("acceptance");
    expect(existsSync(join(path, (next.given as { epic: string }).epic))).toBe(true);
    expect(git(path, "status", "--porcelain")).toBe("");
    // Intake's fix: in the component's repository by --component, then found by its branch.
    const fix = await m.cupola(m.hub, "worktree", "lists-typo", "--component", "web");
    expect(fix.path).toBe(join(m.hub, "acme-web.worktrees", "lists-typo"));
    expect((await m.cupola(m.hub, "worktree", "lists-typo")).path).toBe(fix.path);
  }, 60_000);
});

describe("an epic with specs in two repositories", () => {
  it("gets an epic branch in each repository it touches, waits across them, and aborts in all", async () => {
    const m = multiRepo();
    await m.cupola(m.hub, "workspace", "setup");
    writeFileSync(
      join(m.base, "case.md"),
      "---\nkind: case\nmethod: 1\nid: lists-cannot-be-shared\ntitle: I can't share\nfiled: 2026-11-17\nimpact: confirmed\n---\n\n## Problem\n\nNo.\n\n## Solved when\n\n- S1 yes\n\n## Log\n",
    );
    await m.cupola(m.hub, "work", "file", "--body-file", join(m.base, "case.md"));
    agree(m.hub, "share", "  - component: api\n  - component: web\n    after: [api]");
    const branch = await m.cupola(m.hub, "epic", "branch", "share");
    expect(branch.branches).toEqual([
      { repo: "acme/acme-project", created: true },
      { repo: "acme/acme-api", created: true },
      { repo: "acme/acme-web", created: true },
    ]);
    for (const slug of ["acme/acme-project", "acme/acme-api", "acme/acme-web"]) {
      expect(
        git(m.base, "--git-dir", m.remotes.get(slug) as string, "branch", "--list", "epic/share"),
      ).toContain("epic/share");
    }
    const paths: Record<string, string> = {};
    for (const c of ["api", "web"]) {
      const spec = `share-${c}`;
      paths[c] = (await m.cupola(m.hub, "worktree", spec, "--from", "origin/epic/share"))
        .path as string;
      expect(paths[c]).toBe(join(m.hub, `acme-${c}.worktrees`, spec));
      git(paths[c] as string, "config", "user.email", "ana@example.com");
      git(paths[c] as string, "config", "user.name", "Ana");
      await m.cupola(paths[c] as string, "spec", "init", spec, "--epic", "share");
      writeFileSync(join(m.base, "body.md"), "In progress.\n");
      await m.cupola(
        paths[c] as string,
        "change",
        "open",
        spec,
        "--title",
        spec,
        "--body-file",
        join(m.base, "body.md"),
      );
    }
    // web's design waits for api's, which is in another repository.
    const web = paths.web as string;
    const first = await m.cupola(web, "run", "next", "share-web");
    expect(first.phase).toBe("acceptance");
    const outcome = (first.given as { outcome: string }).outcome;
    writeFileSync(
      join(web, outcome),
      JSON.stringify({ phase: "acceptance", result: "done", note: "x" }),
    );
    await m.cupola(web, "run", "record", "share-web", "--outcome", outcome);
    expect(await m.cupola(web, "run", "next", "share-web")).toMatchObject({ stopped: "waiting" });
    // Status is read from the hub.
    const epic = await m.cupola(m.hub, "status", "share");
    expect(epic.specs).toEqual([
      expect.objectContaining({ id: "share-api", movable: true }),
      expect.objectContaining({ id: "share-web", status: "waiting", movable: false }),
    ]);
    // Its spec changes are in their own repositories.
    expect(m.hosts.get("acme/acme-api")?.changes.get("cupola/share-api")).toBeDefined();
    expect(m.hosts.get("acme/acme-web")?.changes.get("cupola/share-web")).toBeDefined();
    // Sync: every epic branch is up to date.
    expect((await m.cupola(m.hub, "epic", "sync", "share")).conflicts).toEqual([]);

    writeFileSync(join(m.base, "why.md"), "Not worth it.\n");
    const aborted = await m.cupola(
      m.hub,
      "epic",
      "abort",
      "share",
      "--body-file",
      join(m.base, "why.md"),
    );
    expect((aborted.closed as string[]).length).toBe(2);
    expect(aborted.logged).toEqual(["lists-cannot-be-shared"]);
    expect(m.hosts.get("acme/acme-web")?.changes.get("cupola/share-web")?.state).toBe("closed");
    expect((await m.cupola(m.hub, "status", "share")).status).toBe("aborted");
  }, 90_000);
});

describe("the release of an epic across repositories", () => {
  it("opens one release change per repository in merge order, and release lasts until every one is merged", async () => {
    const m = multiRepo();
    await m.cupola(m.hub, "workspace", "setup");
    // web is released first: api relies on it.
    agree(m.hub, "share", "  - component: api\n    after: [web]\n  - component: web");
    await m.cupola(m.hub, "epic", "branch", "share");
    for (const c of ["api", "web"]) {
      const spec = `share-${c}`;
      const path = (await m.cupola(m.hub, "worktree", spec, "--from", "origin/epic/share"))
        .path as string;
      git(path, "config", "user.email", "ana@example.com");
      git(path, "config", "user.name", "Ana");
      await m.cupola(path, "spec", "init", spec, "--epic", "share");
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
      const change = m.hosts.get(`acme/acme-${c}`)?.changes.get(`cupola/${spec}`);
      if (change) change.state = "merged";
    }
    expect((await m.cupola(m.hub, "status", "share")).status).toBe("accepting");

    const epicPath = (await m.cupola(m.hub, "worktree", "share", "--epic-branch")).path as string;
    git(epicPath, "config", "user.email", "ana@example.com");
    git(epicPath, "config", "user.name", "Ana");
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
      ["acme/acme-web", 1],
      ["acme/acme-api", 2],
      ["acme/acme-project", 3],
    ]);
    const api = m.hosts.get("acme/acme-api")?.changes.get("epic/share");
    expect(api?.body).toContain('"repo":"acme/acme-api","order":2,"of":3');
    expect(api?.body).toContain(
      "- Merge order: **2 of 3** — acme/acme-web → acme/acme-api → acme/acme-project. Merge this after acme/acme-web is deployed.",
    );

    // A release that went missing (a failed open) is opened again; the others are kept.
    m.hosts.get("acme/acme-api")?.changes.delete("epic/share");
    const again = await m.cupola(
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
    expect((again.releases as unknown[]).length).toBe(3);
    expect(m.hosts.get("acme/acme-api")?.changes.get("epic/share")).toBeDefined();
    // The epic's run, finished, names every repository's release change in merge order.
    const releaseOf = (slug: string) => m.hosts.get(slug)?.changes.get("epic/share");
    for (const slug of ["acme/acme-web", "acme/acme-api", "acme/acme-project"]) {
      const c = releaseOf(slug);
      if (c) c.draft = true; // as opened by the run, before its finish
    }
    for (;;) {
      const next = await m.cupola(epicPath, "run", "next", "share");
      if (!next.phase) break;
      const given = next.given as { outcome: string };
      writeFileSync(
        join(epicPath, given.outcome),
        JSON.stringify({ phase: next.phase, result: "done", note: "ok" }),
      );
      await m.cupola(epicPath, "run", "record", "share", "--outcome", given.outcome);
    }
    const finished = await m.cupola(
      epicPath,
      "run",
      "finish",
      "share",
      "--body-file",
      join(m.base, "release.md"),
    );
    const urls = ["acme/acme-web", "acme/acme-api", "acme/acme-project"].map(
      (slug) => releaseOf(slug)?.url,
    );
    expect(finished.changes).toEqual(urls);
    expect(
      ["acme/acme-web", "acme/acme-api", "acme/acme-project"].map((slug) => releaseOf(slug)?.draft),
    ).toEqual([false, false, false]);
    expect(finished.note).toBe(`ready for release: ${urls.join(", then ")} (merged in this order)`);
    const g4 = await m.cupola(m.hub, "status", "share");
    expect(g4).toMatchObject({ status: "awaiting-release", gate: "release" });
    expect((g4.change as { url: string }).url).toBe(
      m.hosts.get("acme/acme-web")?.changes.get("epic/share")?.url,
    );
    for (const [slug, last] of [
      ["acme/acme-web", false],
      ["acme/acme-api", false],
      ["acme/acme-project", true],
    ] as const) {
      const c = m.hosts.get(slug)?.changes.get("epic/share");
      if (c) c.state = "merged";
      const s = await m.cupola(m.hub, "status", "share");
      expect(s.status).toBe(last ? "done" : "awaiting-release");
    }
  }, 90_000);
});

describe("the only spec of an epic outside the hub", () => {
  it("writes the epic's system entries in the hub, opened at the finish as a system change merged with it", async () => {
    const m = multiRepo();
    await m.cupola(m.hub, "workspace", "setup");
    agree(m.hub, "share", "  - component: api");
    const path = (await m.cupola(m.hub, "worktree", "share-api")).path as string;
    git(path, "config", "user.email", "ana@example.com");
    git(path, "config", "user.name", "Ana");
    await m.cupola(path, "spec", "init", "share-api", "--epic", "share");
    writeFileSync(join(m.base, "body.md"), "In progress.\n");
    await m.cupola(
      path,
      "change",
      "open",
      "share-api",
      "--title",
      "share-api",
      "--body-file",
      join(m.base, "body.md"),
    );
    let hubFiles: string | undefined;
    for (;;) {
      const next = await m.cupola(path, "run", "next", "share-api");
      if (!next.phase) {
        expect(next.stopped).toBe("acceptance");
        break;
      }
      const given = next.given as { outcome: string; hub?: string };
      if (next.phase === "accept") {
        hubFiles = given.hub;
        expect(hubFiles).toBe(join(m.base, "ws", "acme-project.worktrees", "share-system"));
        const h = hubFiles as string;
        git(h, "config", "user.email", "ana@example.com");
        git(h, "config", "user.name", "Ana");
        mkdirSync(join(h, ".cupola/behavior/system"), { recursive: true });
        writeFileSync(join(h, ".cupola/behavior/system", "sharing.md"), "# Sharing\n");
        git(h, "add", ".");
        git(h, "commit", "-qm", "accept: share");
      } else expect(given.hub).toBeUndefined();
      writeFileSync(
        join(path, given.outcome),
        JSON.stringify({ phase: next.phase, result: "done", note: "ok" }),
      );
      await m.cupola(path, "run", "record", "share-api", "--outcome", given.outcome);
    }
    expect(hubFiles).toBeDefined();
    writeFileSync(
      join(m.base, "final.md"),
      "## Needs confirmation\n\nMerging this releases epic `share`.\n",
    );
    // An entry left uncommitted in the hub stops the finish before the spec is offered at acceptance.
    writeFileSync(join(hubFiles as string, ".cupola/behavior/system", "more.md"), "# More\n");
    const stopped = await m.run(
      path,
      "run",
      "finish",
      "share-api",
      "--body-file",
      join(m.base, "final.md"),
    );
    expect(stopped.code).toBe(1);
    expect(stopped.out).toMatch(/uncommitted changes/);
    expect(m.hosts.get("acme/acme-api")?.changes.get("cupola/share-api")?.draft).toBe(true);
    rmSync(join(hubFiles as string, ".cupola/behavior/system", "more.md"));
    const finished = await m.cupola(
      path,
      "run",
      "finish",
      "share-api",
      "--body-file",
      join(m.base, "final.md"),
    );
    const hubHost = m.hosts.get("acme/acme-project");
    const system = hubHost?.changes.get("cupola/share-system");
    expect(finished.system).toBe(system?.url);
    expect(system).toMatchObject({ base: "main", draft: false });
    expect(system?.body).toContain("- .cupola/behavior/system/sharing.md");
    // Merging the spec alone is not the release: the system change goes with it.
    const spec = m.hosts.get("acme/acme-api")?.changes.get("cupola/share-api");
    if (spec) spec.state = "merged";
    expect(await m.cupola(m.hub, "status", "share")).toMatchObject({
      status: "awaiting-acceptance",
      gate: "acceptance",
    });
    // So is the spec itself, which cupola-complete reads.
    expect(await m.cupola(m.hub, "status", "share-api")).toMatchObject({
      status: "awaiting-acceptance",
      gate: "acceptance",
    });
    if (system) system.state = "merged";
    expect((await m.cupola(m.hub, "status", "share")).status).toBe("done");
  }, 90_000);
});

describe("a shared e2e environment of another repository", () => {
  it("is locked in the repository of its component, for a work of a component it covers", async () => {
    const m = multiRepo();
    await m.cupola(m.hub, "workspace", "setup");
    // api's repository lists its shared staging, which runs web's code too.
    const api = join(m.hub, "acme-api");
    git(api, "config", "user.email", "ana@example.com");
    git(api, "config", "user.name", "Ana");
    mkdirSync(join(api, ".kiro", "steering"), { recursive: true });
    writeFileSync(
      join(api, ".kiro", "steering", "e2e.md"),
      "---\nkind: e2e\nmethod: 1\ncomponents: [api]\n---\n\n# E2E\n\n<!-- precise layer -->\n\n### api.staging\n- kind: shared\n- covers: web\n",
    );
    git(api, "add", ".");
    git(api, "commit", "-qm", "e2e profile");
    git(api, "push", "-q", "origin", "HEAD:main");
    expect((await m.cupola(api, "check")).ok).toBe(true);

    const id = "web-share-twice";
    const w = (await m.cupola(m.hub, "worktree", id, "--component", "web")).path as string;
    git(w, "config", "user.email", "ana@example.com");
    git(w, "config", "user.name", "Ana");
    mkdirSync(join(w, ".cupola", "specs"), { recursive: true });
    writeFileSync(
      join(w, ".cupola", "specs", `${id}.md`),
      `---\nkind: fix\nmethod: 1\nid: ${id}\ncomponent: web\nrestores: [sharing.same-address-shares-once]\nfiled: 2026-11-20\nfiled-by: cupola-intake\n---\n\n# Sharing twice\n`,
    );
    git(w, "add", ".");
    git(w, "commit", "-qm", "fix: file");
    writeFileSync(join(m.base, "b.md"), "## Needs confirmation\n\nIn progress.\n");
    await m.cupola(w, "change", "open", id, "--title", "Fix", "--body-file", join(m.base, "b.md"));
    const record = (outcome: Record<string, unknown>) => {
      const file = join(w, ".cupola", "runs", id, "outcome.json");
      writeFileSync(file, JSON.stringify({ note: "ok", ...outcome }));
      return m.cupola(w, "run", "record", id, "--outcome", file);
    };
    for (;;) {
      const n = await m.cupola(w, "run", "next", id);
      if (n.phase === "e2e") {
        expect((n.given as { e2eOthers: string[] }).e2eOthers).toHaveLength(1);
        break;
      }
      await record({ phase: n.phase, result: "done" });
    }
    await record({ phase: "e2e", result: "needs-environment", environments: ["api.staging"] });
    const checks = await m.cupola(w, "run", "next", id);
    expect((checks.given as { locks: string[] }).locks).toEqual(["api.staging"]);
    const lockRef = (slug: string) =>
      git(m.base, "--git-dir", m.remotes.get(slug) as string, "for-each-ref", "refs/cupola/locks/");
    expect(lockRef("acme/acme-api")).toContain("refs/cupola/locks/api.staging");
    expect(lockRef("acme/acme-web")).toBe("");
    await record({ phase: "e2e", result: "done" });
    expect(lockRef("acme/acme-api")).toBe("");
  }, 90_000);
});

describe("a component's catalog in its own repository", () => {
  it("is checked there for its component, and a system area belongs to the hub", async () => {
    const m = multiRepo();
    await m.cupola(m.hub, "workspace", "setup");
    const web = join(m.hub, "acme-web");
    const area = (component: string) =>
      `---\nkind: behavior-area\nmethod: 1\narea: sharing\ncomponent: ${component}\nsummary: Owners share lists\n---\n\n# Sharing\n\n## What users do here\n\nOwners share lists.\n\n<!-- precise layer -->\n\n### sharing.same-address-shares-once\n\nSharing again gives the existing share.\n\n- origin: catalog catalog-web-sharing\n- verified: none\n`;
    mkdirSync(join(web, ".cupola/behavior/web"), { recursive: true });
    writeFileSync(join(web, ".cupola/behavior/web", "sharing.md"), area("web"));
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
    agree(m.hub, "share", "  - component: api");
    expect((await m.cupola(m.hub, "worktree", "share-api")).path).toBe(
      join(m.hub, "api.worktrees", "share-api"),
    );
    expect((await m.cupola(join(m.hub, "api"), "doctor")).ok).toBe(true);
  }, 60_000);
});

describe("a merged work whose branch is gone", () => {
  it("is found by its document on its repository's default branch", async () => {
    const m = multiRepo();
    await m.cupola(m.hub, "workspace", "setup");
    const web = join(m.hub, "acme-web");
    git(web, "config", "user.email", "ana@example.com");
    git(web, "config", "user.name", "Ana");
    mkdirSync(join(web, ".cupola", "specs"), { recursive: true });
    writeFileSync(
      join(web, ".cupola", "specs", "web-typo.md"),
      "---\nkind: fix\nmethod: 1\nid: web-typo\ncomponent: web\nrestores: [sharing.x]\nfiled: 2026-11-20\nfiled-by: cupola-intake\n---\n\n# Typo\n",
    );
    git(web, "add", ".");
    git(web, "commit", "-qm", "fix: web-typo (merged)");
    git(web, "push", "-q", "origin", "HEAD:main");
    expect(((await m.cupola(m.hub, "status", "web-typo")).work as { kind: string }).kind).toBe(
      "fix",
    );
  }, 60_000);
});

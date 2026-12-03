import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { hostKindOf, parseConfig } from "../src/config.js";
import { forgetRemotes } from "../src/git.js";
import { CHANGES_BRANCH, gitHost } from "../src/host/git.js";
import { main } from "../src/main.js";
import { git, MULTI_CONFIG, multiRepo } from "./workspace-fixture.js";

/** A bare remote with `main`, and a clone of it with an author. */
function repo() {
  const base = mkdtempSync(join(tmpdir(), "cupola-git-host-"));
  const remote = join(base, "remote.git");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
  const dir = join(base, "work");
  execFileSync("git", ["clone", "-q", remote, dir], { stdio: "ignore" });
  git(dir, "config", "user.email", "ana@example.com");
  git(dir, "config", "user.name", "Ana");
  writeFileSync(join(dir, "README.md"), "# app\n");
  git(dir, "add", ".");
  git(dir, "commit", "-qm", "init");
  git(dir, "push", "-q", "origin", "HEAD:main");
  return { base, remote, dir };
}

/** A branch off main with one commit writing `file`, pushed. */
function branch(dir: string, name: string, file: string, text = `${file}\n`) {
  git(dir, "checkout", "-q", "-B", name, "origin/main");
  writeFileSync(join(dir, file), text);
  git(dir, "add", ".");
  git(dir, "commit", "-qm", `add ${file}`);
  git(dir, "push", "-q", "origin", `HEAD:refs/heads/${name}`);
  git(dir, "checkout", "-q", "--detach");
  // Pushed behind the CLI's back: what it listed of origin is stale, as for a new command.
  forgetRemotes();
}

const remoteLog = (remote: string, ref: string) =>
  git(remote, "log", "--format=%s%n%b", ref).trim();

describe("the git host", () => {
  it("opens, describes, readies, and squash-merges a change, on origin alone", async () => {
    const { dir, remote } = repo();
    const host = gitHost(dir, "acme/app");
    expect(await host.findChange("cupola/share")).toBeUndefined();
    branch(dir, "cupola/share", "share.txt");
    const opened = await host.openChange({
      branch: "cupola/share",
      base: "main",
      title: "Share lists",
      body: "In progress.",
      draft: true,
    });
    expect(opened).toMatchObject({ number: 1, url: "acme/app#1", state: "open", draft: true });
    // Kept on its own branch of origin, nothing in the checkout.
    expect(git(remote, "ls-tree", "--name-only", "-r", CHANGES_BRANCH)).toBe("changes/1.json");
    expect(git(dir, "status", "--porcelain")).toBe("");

    await host.setBody(1, "Done.");
    expect(await host.body(1)).toBe("Done.");
    await expect(host.merge?.(1)).rejects.toThrow("is a draft");
    await host.markReady(1);
    expect(await host.findChange("cupola/share")).toMatchObject({ state: "open", draft: false });
    await expect(host.requestReview(1, "copilot")).rejects.toThrow("subagent");
    expect(await host.feedback(1, () => true)).toEqual({ feedback: [], answers: [] });
    expect(await host.hasCi()).toBe(false);
    expect(await host.checks(1)).toEqual([]);

    await host.merge?.(1);
    // One commit on main, titled by the change, that names it.
    expect(git(remote, "rev-list", "--count", "main")).toBe("2");
    const log = remoteLog(remote, "main~0^!");
    expect(log).toContain("Share lists");
    expect(log).toContain("Done.");
    expect(log).toContain("Cupola-Change: acme/app#1");
    expect(git(remote, "show", "main:share.txt")).toBe("share.txt");
    expect(await host.findChange("cupola/share")).toMatchObject({ state: "merged", draft: false });
    // Merging again changes nothing.
    await host.merge?.(1);
    expect(git(remote, "rev-list", "--count", "main")).toBe("2");
  });

  it("tells a change merged by any merge, and not one whose branch has nothing yet", async () => {
    const { dir, remote } = repo();
    const host = gitHost(dir, "acme/app");
    git(dir, "push", "-q", "origin", "origin/main:refs/heads/cupola/empty");
    forgetRemotes();
    await host.openChange({
      branch: "cupola/empty",
      base: "main",
      title: "Empty",
      body: "",
      draft: false,
    });
    // The branch is still where main is: nothing merged.
    expect((await host.findChange("cupola/empty"))?.state).toBe("open");

    branch(dir, "cupola/ff", "ff.txt");
    await host.openChange({
      branch: "cupola/ff",
      base: "main",
      title: "FF",
      body: "",
      draft: false,
    });
    git(dir, "push", "-q", "origin", "origin/cupola/ff:refs/heads/main");
    forgetRemotes();
    expect((await host.findChange("cupola/ff"))?.state).toBe("merged");
    expect(git(remote, "rev-parse", "main")).toBe(git(remote, "rev-parse", "cupola/ff"));
  });

  it("closes a change, opens a new one for the same branch, and refuses a conflict", async () => {
    const { dir } = repo();
    const host = gitHost(dir, "acme/app");
    branch(dir, "cupola/a", "a.txt", "one\n");
    await host.openChange({ branch: "cupola/a", base: "main", title: "A", body: "", draft: false });
    await host.closeChange(1, "Dropped.");
    expect((await host.findChange("cupola/a"))?.state).toBe("closed");
    await expect(host.merge?.(1)).rejects.toThrow("is closed");
    const again = await host.openChange({
      branch: "cupola/a",
      base: "main",
      title: "A",
      body: "",
      draft: false,
    });
    expect(again).toMatchObject({ number: 2, state: "open" });
    expect((await host.findChange("cupola/a"))?.number).toBe(2);

    // main moved on with the same file: the change cannot be merged as it is.
    branch(dir, "other", "a.txt", "two\n");
    git(dir, "push", "-q", "origin", "origin/other:refs/heads/main");
    forgetRemotes();
    await expect(host.merge?.(2)).rejects.toThrow("conflicts with main");
  });
});

describe("a repository's own host", () => {
  const base = {
    ...MULTI_CONFIG,
    repositories: { "acme/acme-api": { host: { kind: "git" }, url: "ssh://git.example.com/api" } },
  };

  it("is the project's unless the repository names one", () => {
    const config = parseConfig(JSON.stringify(base));
    expect(hostKindOf(config, "acme/acme-api")).toBe("git");
    expect(hostKindOf(config, "ACME/acme-api")).toBe("git");
    expect(hostKindOf(config, "acme/acme-web")).toBe("github");
  });

  it("is refused where the hub's or the reviewer's needs cannot be met", () => {
    const problems = (config: object) => {
      try {
        parseConfig(JSON.stringify(config));
        return [];
      } catch (error) {
        return (error as { problems: string[] }).problems;
      }
    };
    expect(problems({ ...base, review: { reviewer: "copilot" } })).toEqual([
      "review.reviewer: acme/acme-api is on a git host, which has no reviewer to ask: use subagent",
    ]);
    expect(
      problems({ ...base, host: { kind: "git" }, tracker: { kind: "github-issues" } })[0],
    ).toContain("tracker.kind: github-issues needs the hub on GitHub");
    expect(problems({ ...base, repositories: { "acme/other": {} } })).toEqual([
      "repositories.acme/other: is neither the hub nor a component's repository",
    ]);
  });
});

describe("a change on a git host, for a person", () => {
  const ID = "catalog-app-sharing";

  /** Runs the CLI in `cwd` against the repository's git host, as a person would (no `--json`). */
  async function cupola(cwd: string, ...argv: string[]) {
    const out: string[] = [];
    await main(argv, {
      out: (l) => out.push(l),
      err: (l) => out.push(l),
      cwd,
      env: { CUPOLA_SESSION: "s1" },
      host: (root) => gitHost(root, "acme/app"),
    });
    return out.join("\n");
  }

  it("is read with `cupola change show`, which the acceptance status points to", async () => {
    const { dir } = repo();
    git(dir, "checkout", "-q", "main");
    mkdirSync(join(dir, ".cupola"));
    writeFileSync(
      join(dir, ".cupola", "config.json"),
      JSON.stringify({
        version: 1,
        language: "en",
        hub: "acme/app",
        components: [{ name: "app", path: ".", role: "App" }],
        host: { kind: "git" },
        tracker: { kind: "files" },
        engine: { kind: "cc-sdd" },
        review: { reviewer: "subagent" },
      }),
    );
    git(dir, "add", ".");
    git(dir, "commit", "-qm", "cupola");
    git(dir, "push", "-q", "origin", "HEAD:main");
    git(dir, "remote", "set-head", "origin", "main");
    git(dir, "checkout", "-q", "-b", `cupola/${ID}`);
    mkdirSync(join(dir, ".cupola", "specs"));
    writeFileSync(
      join(dir, ".cupola", "specs", `${ID}.md`),
      `---\nkind: catalog\nmethod: 1\nid: ${ID}\ncomponent: app\narea: sharing\nfiled: 2026-11-19\nfiled-by: cupola-catalog\n---\n\n# Catalog app / sharing\n`,
    );
    git(dir, "add", ".");
    git(dir, "commit", "-qm", "file catalog spec");
    const body = join(dir, "..", "body.md");
    writeFileSync(body, "## Needs confirmation\n\n1. 4 entries describe sharing.\n");
    await cupola(dir, "change", "open", ID, "--title", "Catalog app/sharing", "--body-file", body);
    await gitHost(dir, "acme/app").markReady(1);

    // Not a page anyone can open: the change is printed whole, its description included.
    const shown = await cupola(dir, "change", "show", ID);
    expect(shown.split("\n").slice(0, 2)).toEqual(["Catalog app/sharing", "open: acme/app#1"]);
    expect(shown).toContain("1. 4 entries describe sharing.");
    expect(await cupola(dir, "change", "show", "catalog-app-other")).toBe(
      "catalog-app-other has no change",
    );

    const status = JSON.parse(await cupola(dir, "status", ID, "--json"));
    expect(status).toMatchObject({ status: "awaiting-acceptance", gate: "acceptance" });
    expect(status.next.text).toBe(
      `Read "Needs confirmation" in \`cupola change show ${ID}\`, merge it with \`cupola change merge ${ID}\`, then run the command; or comment, ask for a try, or give a No-Go with \`cupola-decide ${ID}\`.`,
    );

    // An epic's release is found from any branch, and read the same way.
    git(dir, "push", "-q", "origin", `HEAD:refs/heads/epic/share`);
    forgetRemotes();
    await gitHost(dir, "acme/app").openChange({
      branch: "epic/share",
      base: "main",
      title: "Release share",
      body: "## Release\n\nShares lists.\n",
      draft: false,
    });
    const release = await cupola(dir, "change", "show", "share", "--release");
    expect(release.split("\n").slice(0, 3)).toEqual([
      "Release share",
      "open: acme/app#2",
      "release 1 of 1, in acme/app",
    ]);
    expect(release).toContain("Shares lists.");
    expect(await cupola(dir, "change", "show", "other", "--release")).toBe(
      "other has no release change",
    );
  });

  it("says how a person reads and merges a change, and that it takes no reactions", async () => {
    const host = gitHost(repo().dir, "acme/app");
    const change = { number: 1, url: "acme/app#1", state: "open" as const, draft: false };
    expect(await host.reach(change, "share", { release: true })).toEqual({
      read: "`cupola change show share --release`",
      merge: "merge it with `cupola change merge share --release`",
      reactions: false,
    });
    expect(await host.reactions(1, () => true)).toEqual([]);
    await expect(host.reply(1, "x", "y")).rejects.toThrow(/people react in a session/);
  });
});

describe("code on a git host, with every document in the hub", () => {
  const CONFIG = {
    ...MULTI_CONFIG,
    documents: "hub",
    components: [{ name: "api", repo: "acme/acme-api", role: "API" }],
    repositories: { "acme/acme-api": { host: { kind: "git" } } },
  };

  it("opens the code change on origin and merges it with `change merge`, the hub's left to its host", async () => {
    const m = multiRepo(CONFIG, (slug, root) =>
      slug === "acme/acme-api" ? gitHost(root, slug) : undefined,
    );
    await m.cupola(m.hub, "workspace", "setup");
    mkdirSync(join(m.hub, ".cupola/epics", "share"), { recursive: true });
    writeFileSync(
      join(m.hub, ".cupola/epics/share/epic.md"),
      "---\nkind: epic\nmethod: 1\nid: share\ntitle: Share\ncases: [c]\ncompatibility: not-required\nspecs:\n  - component: api\n---\n\n# Share\n",
    );
    git(m.hub, "add", ".");
    git(m.hub, "commit", "-qm", "epic: share");
    git(m.hub, "push", "-q", "origin", "HEAD:main");
    const path = (await m.cupola(m.hub, "worktree", "share-api")).path as string;
    for (const p of [path, join(path, "acme-api")]) {
      git(p, "config", "user.email", "ana@example.com");
      git(p, "config", "user.name", "Ana");
    }
    await m.cupola(path, "spec", "init", "share-api", "--epic", "share");
    const code = join(path, "acme-api");
    writeFileSync(join(code, "share.ts"), "export const share = 1;\n");
    git(code, "add", ".");
    git(code, "commit", "-qm", "feat: share");
    writeFileSync(join(m.base, "body.md"), "Shares lists.\n");
    const opened = await m.cupola(
      path,
      "change",
      "open",
      "share-api",
      "--title",
      "Share lists",
      "--body-file",
      join(m.base, "body.md"),
    );
    const api = m.remotes.get("acme/acme-api") as string;
    expect((opened.code as { change: { url: string } }[])[0]?.change.url).toBe("acme/acme-api#1");
    expect(git(api, "ls-tree", "--name-only", "-r", CHANGES_BRANCH)).toBe("changes/1.json");

    // A draft is not at its gate.
    const early = await m.run(m.hub, "change", "merge", "share-api");
    expect(early.code).toBe(1);
    expect(early.out).toContain("is a draft");
    await gitHost(join(m.hub, "acme-api"), "acme/acme-api").markReady(1);
    const hubChange = m.hosts.get("acme/acme-project")?.changes.get("cupola/share-api");
    if (hubChange) hubChange.draft = false;

    const merged = await m.cupola(m.hub, "change", "merge", "share-api");
    expect(merged).toEqual({ merged: ["acme/acme-api#1"], merge_on_host: hubChange?.url });
    expect(git(api, "log", "-1", "--format=%s", "main")).toBe("Share lists");
    expect(git(api, "show", "main:share.ts")).toBe("export const share = 1;");
    // Nothing of Cupola on the code's main.
    expect(git(api, "ls-tree", "--name-only", "main")).toBe("README.md\nshare.ts");

    if (hubChange) hubChange.state = "merged";
    expect(await m.cupola(m.hub, "change", "merge", "share-api")).toEqual({ merged: [] });
  });
});

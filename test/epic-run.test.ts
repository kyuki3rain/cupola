import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/main.js";
import { fakeHost } from "./fake-host.js";

const EPIC = `---
kind: epic
method: 1
id: shared-lists
title: Owners share lists by email
cases: [lists-cannot-be-shared]
compatibility: not-required
specs:
  - component: api
  - component: web
    after: [api]
---

# Owners share lists by email
`;

const INIT = `{
  "feature_name": "{{FEATURE_NAME}}",
  "created_at": "{{TIMESTAMP}}",
  "language": "en",
  "approvals": { "tasks": { "generated": false, "approved": false } }
}
`;

describe("an epic with two specs", () => {
  it("runs on its epic branch, and a consumer's design waits for its provider's", async () => {
    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
    const base = mkdtempSync(join(tmpdir(), "cupola-epic-run-"));
    const remote = join(base, "remote.git");
    const dir = join(base, "app");
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
    execFileSync("git", ["clone", "-q", remote, dir], { stdio: "ignore" });
    git(dir, "config", "user.email", "ana@example.com");
    git(dir, "config", "user.name", "Ana");
    mkdirSync(join(dir, ".cupola"));
    writeFileSync(
      join(dir, ".cupola", "config.json"),
      JSON.stringify({
        version: 1,
        language: "en",
        hub: "acme/app",
        components: [
          { name: "api", role: "API" },
          { name: "web", path: "web", role: "Web" },
        ],
        host: { kind: "github" },
        tracker: { kind: "files" },
        engine: { kind: "cc-sdd" },
        review: { reviewer: "subagent" },
      }),
    );
    mkdirSync(join(dir, ".kiro", "settings", "templates", "specs"), { recursive: true });
    writeFileSync(join(dir, ".kiro", "settings", "templates", "specs", "init.json"), INIT);
    mkdirSync(join(dir, ".cupola/epics", "shared-lists"), { recursive: true });
    writeFileSync(join(dir, ".cupola/epics", "shared-lists", "epic.md"), EPIC);
    writeFileSync(join(dir, "README.md"), "app\n");
    git(dir, "add", ".");
    git(dir, "commit", "-qm", "init, and the agreed epic");
    git(dir, "push", "-q", "origin", "HEAD:main");
    git(dir, "remote", "set-head", "origin", "main");
    const host = fakeHost();
    const run = async (cwd: string, ...argv: string[]) => {
      const out: string[] = [];
      const code = await main([...argv, "--json"], {
        out: (l) => out.push(l),
        err: (l) => out.push(l),
        cwd,
        env: { CUPOLA_SESSION: "s1" },
        host: () => host,
        now: () => new Date("2026-11-20T09:00:00Z"),
      });
      return { code, json: JSON.parse(out.join("\n")) };
    };
    const cupola = async (cwd: string, ...argv: string[]) => {
      const { code, json } = await run(cwd, ...argv);
      if (code !== 0) throw new Error(JSON.stringify(json));
      return json;
    };

    expect(await cupola(dir, "status", "shared-lists")).toMatchObject({
      status: "in-progress",
      turn: "ai",
      specs: [
        { id: "shared-lists-api", status: "not-created" },
        { id: "shared-lists-web", status: "not-created" },
      ],
      next: { command: "cupola-epic-run shared-lists" },
    });

    // The epic branch, then each spec on its own branch from it.
    expect(await cupola(dir, "epic", "branch", "shared-lists")).toEqual({
      epic: "shared-lists",
      branch: "epic/shared-lists",
      created: true,
    });
    expect((await cupola(dir, "epic", "branch", "shared-lists")).created).toBe(false);
    const paths: Record<string, string> = {};
    for (const c of ["api", "web"]) {
      const spec = `shared-lists-${c}`;
      paths[c] = (await cupola(dir, "worktree", spec, "--from", "origin/epic/shared-lists"))
        .path as string;
      await cupola(paths[c] as string, "spec", "init", spec, "--epic", "shared-lists");
    }
    const api = paths.api as string;
    const web = paths.web as string;

    // Its change targets the epic branch, without being told.
    writeFileSync(join(base, "body.md"), "In progress.\n");
    await cupola(
      api,
      "change",
      "open",
      "shared-lists-api",
      "--title",
      "Spec",
      "--body-file",
      join(base, "body.md"),
    );
    expect(host.changes.get("cupola/shared-lists-api")?.base).toBe("epic/shared-lists");

    // The consumer's acceptance runs; its design waits for the provider's.
    const first = await cupola(web, "run", "next", "shared-lists-web");
    expect(first.phase).toBe("acceptance");
    writeFileSync(
      join(web, first.given.outcome),
      JSON.stringify({ phase: "acceptance", result: "done", note: "2 tests" }),
    );
    await cupola(web, "run", "record", "shared-lists-web", "--outcome", first.given.outcome);
    expect(await cupola(web, "run", "next", "shared-lists-web")).toEqual({
      spec: "shared-lists-web",
      stopped: "waiting",
      note: "its design waits for the design of shared-lists-api",
    });
    const record = JSON.parse(
      readFileSync(join(web, ".cupola", "runs", "shared-lists-web", "record.json"), "utf8"),
    );
    expect(record.active).toBeNull();
    expect(await cupola(dir, "status", "shared-lists-web")).toMatchObject({
      work: { kind: "spec", id: "shared-lists-web", epic: "shared-lists" },
      status: "waiting",
      next: { command: "cupola-epic-run shared-lists" },
    });
    expect((await cupola(dir, "status", "shared-lists")).specs).toEqual([
      { id: "shared-lists-api", status: "ai-working", gate: null, active: null, movable: true },
      { id: "shared-lists-web", status: "waiting", gate: null, active: null, movable: false },
    ]);

    // A run stopped by something outside the AI's control: the human's turn, and nothing moves.
    const stuck = await cupola(api, "run", "next", "shared-lists-api");
    expect(stuck.phase).toBe("acceptance");
    writeFileSync(
      join(api, stuck.given.outcome),
      JSON.stringify({
        phase: "acceptance",
        result: "blocked",
        blocker: "authentication to the test database expired",
        note: "stopped",
      }),
    );
    await cupola(api, "run", "record", "shared-lists-api", "--outcome", stuck.given.outcome);
    expect(await cupola(dir, "status", "shared-lists-api")).toMatchObject({
      status: "blocked",
      turn: "human",
      blocked: { blocker: "authentication to the test database expired" },
      next: { kind: "run", command: "cupola-spec-run shared-lists-api" },
    });
    // Nothing to wait for: the human fixes it and resumes the run.
    expect(await cupola(dir, "wait", "shared-lists-api")).toMatchObject({
      waited: false,
      changed: false,
      status: { status: "blocked" },
    });
    const blockedEpic = await cupola(dir, "status", "shared-lists");
    expect(blockedEpic).toMatchObject({
      status: "in-progress",
      turn: "human",
      next: { kind: "run", command: "cupola-epic-run shared-lists" },
    });
    expect(blockedEpic.next.text).toContain("authentication to the test database expired");
    expect(blockedEpic.specs[0]).toMatchObject({
      id: "shared-lists-api",
      status: "blocked",
      movable: false,
    });
    // Resumed once it is fixed — by the epic's run, whose runner is named after its session:
    // the phase runs again, the spec is no longer blocked, and the epic shows its run running.
    const runner = ["--session", "cupola-shared-lists-1763629200-api"];
    const again = await cupola(api, "run", "next", "shared-lists-api", ...runner);
    expect(again.phase).toBe("acceptance");
    const resumed = await cupola(dir, "status", "shared-lists");
    expect(resumed.specs[0]).toMatchObject({
      id: "shared-lists-api",
      status: "ai-working",
      active: { session: "cupola-shared-lists-1763629200-api" },
    });
    expect(resumed.running).toEqual({
      session: "cupola-shared-lists-1763629200",
      specs: ["shared-lists-api"],
    });
    writeFileSync(
      join(api, again.given.outcome),
      JSON.stringify({ phase: "acceptance", result: "done", note: "2 tests" }),
    );
    await cupola(
      api,
      "run",
      "record",
      "shared-lists-api",
      "--outcome",
      again.given.outcome,
      ...runner,
    );
    // Between its phases the runner keeps its marker: the epic's run is still seen running.
    expect((await cupola(dir, "status", "shared-lists")).running).toMatchObject({
      session: "cupola-shared-lists-1763629200",
    });
    const held = await cupola(dir, "status", "shared-lists-api");
    expect(held.status).toBe("ai-working");
    // The only take-over a human gives is the epic's run's, naming the session that held it.
    expect(held.next).toMatchObject({
      kind: "nothing",
      command: "cupola-epic-run shared-lists --take-over cupola-shared-lists-1763629200-api",
    });
    const epicHeld = await cupola(dir, "status", "shared-lists");
    expect(epicHeld.next.text).toContain(
      "take it over with `cupola-epic-run shared-lists --take-over cupola-shared-lists-1763629200`",
    );
    // That session is gone: a new epic's run takes every marker of it over, by its session.
    const takenOver = await cupola(
      api,
      "run",
      "next",
      "shared-lists-api",
      "--session",
      "cupola-shared-lists-1763700000-api",
      "--take-over",
      "cupola-shared-lists-1763629200",
    );
    expect(takenOver.phase).toBe("design");
    expect((await cupola(dir, "status", "shared-lists")).running).toMatchObject({
      session: "cupola-shared-lists-1763700000",
    });

    // The provider's design is done (its tasks are approved): the consumer's design starts.
    const specJson = join(api, ".kiro", "specs", "shared-lists-api", "spec.json");
    const json = JSON.parse(readFileSync(specJson, "utf8"));
    json.approvals.tasks.approved = true;
    writeFileSync(specJson, JSON.stringify(json, null, 2));
    git(api, "commit", "-qam", "spec: design shared-lists-api");
    git(api, "push", "-q");
    expect((await cupola(web, "run", "next", "shared-lists-web")).phase).toBe("design");

    // main moves on: the epic branch takes it in.
    writeFileSync(join(dir, "README.md"), "app, released\n");
    git(dir, "commit", "-qam", "fix: something");
    git(dir, "push", "-q", "origin", "HEAD:main");
    expect(await cupola(dir, "epic", "sync", "shared-lists")).toMatchObject({ merged: true });
    expect((await cupola(dir, "epic", "sync", "shared-lists")).merged).toBe(false);
    expect(git(dir, "show", "origin/epic/shared-lists:README.md")).toBe("app, released");

    // A conflict is left in a worktree for the AI to resolve.
    git(dir, "fetch", "-q", "origin");
    git(dir, "checkout", "-q", "-b", "on-epic", "origin/epic/shared-lists");
    writeFileSync(join(dir, "README.md"), "app, on the epic\n");
    git(dir, "commit", "-qam", "spec change on the epic branch");
    git(dir, "push", "-q", "origin", "HEAD:epic/shared-lists");
    git(dir, "checkout", "-q", "main");
    writeFileSync(join(dir, "README.md"), "app, on main\n");
    git(dir, "commit", "-qam", "another fix");
    git(dir, "push", "-q", "origin", "HEAD:main");
    const conflict = await run(dir, "epic", "sync", "shared-lists");
    expect(conflict.code).toBe(1);
    expect(conflict.json).toMatchObject({ merged: false, conflicts: ["README.md"] });
    expect((await run(dir, "epic", "sync", "shared-lists")).json.error).toMatch(
      /an earlier sync stopped on a conflict/,
    );

    // Merged into the epic branch, with its own branch gone, a spec is still found.
    git(api, "push", "-q", "origin", "HEAD:refs/heads/epic/shared-lists", "--force");
    git(api, "push", "-q", "origin", "--delete", "cupola/shared-lists-api");
    git(dir, "worktree", "remove", "--force", api);
    git(dir, "branch", "-q", "-D", "cupola/shared-lists-api");
    host.changes.set("cupola/shared-lists-api", {
      number: 7,
      url: "https://example.com/7",
      state: "merged",
      draft: false,
      base: "epic/shared-lists",
      title: "",
      body: "",
    });
    expect(await cupola(dir, "status", "shared-lists-api")).toMatchObject({
      work: { kind: "spec" },
      status: "done",
    });

    // A fix spec the acceptance check added keeps the epic in progress.
    const fix = (
      await cupola(dir, "worktree", "shared-lists-api-fix-1", "--from", "origin/epic/shared-lists")
    ).path as string;
    mkdirSync(join(fix, ".cupola", "specs"), { recursive: true });
    writeFileSync(
      join(fix, ".cupola", "specs", "shared-lists-api-fix-1.md"),
      "---\nkind: fix-spec\nmethod: 1\nid: shared-lists-api-fix-1\ncomponent: api\nepic: shared-lists\nrestores: [C1.g1]\nfiled: 2026-11-20\nfiled-by: cupola-epic-accept\n---\n\n# Sharing fails\n",
    );
    git(fix, "add", ".");
    git(fix, "commit", "-qm", "fix: file shared-lists-api-fix-1");
    await cupola(
      fix,
      "change",
      "open",
      "shared-lists-api-fix-1",
      "--title",
      "Fix spec",
      "--body-file",
      join(base, "body.md"),
    );
    expect(host.changes.get("cupola/shared-lists-api-fix-1")?.base).toBe("epic/shared-lists");
    const merged = (branch: string, number: number, base = "epic/shared-lists") =>
      host.changes.set(branch, {
        number,
        url: `https://example.com/${number}`,
        state: "merged",
        draft: false,
        base,
        title: "",
        body: "",
      });
    merged("cupola/shared-lists-web", 8);
    const withFix = await cupola(dir, "status", "shared-lists");
    expect(withFix.status).toBe("in-progress");
    expect(withFix.specs.map((s: { id: string }) => s.id)).toEqual([
      "shared-lists-api",
      "shared-lists-web",
      "shared-lists-api-fix-1",
    ]);
    // A broken fix spec of another epic whose name starts the same way is that epic's to report.
    const other = join(base, "other");
    execFileSync("git", ["clone", "-q", "-b", "epic/shared-lists", remote, other], {
      stdio: "ignore",
    });
    git(other, "config", "user.email", "sam@example.com");
    git(other, "config", "user.name", "Sam");
    mkdirSync(join(other, ".cupola", "specs"), { recursive: true });
    writeFileSync(
      join(other, ".cupola", "specs", "shared-lists-v2-api-fix-1.md"),
      "---\nkind: fix-spec\nmethod: 1\nid: shared-lists-v2-api-fix-1\ncomponent: api\nepic: ../x\n---\n",
    );
    git(other, "add", ".");
    git(other, "commit", "-qm", "a broken fix spec");
    git(other, "push", "-q", "origin", "HEAD:refs/heads/cupola/shared-lists-v2-api-fix-1");
    expect(
      (await cupola(dir, "status", "shared-lists")).specs.map((s: { id: string }) => s.id),
    ).toEqual(["shared-lists-api", "shared-lists-web", "shared-lists-api-fix-1"]);
    expect((await run(dir, "status", "shared-lists-v2-api-fix-1")).json.error).toMatch(
      /shared-lists-v2-api-fix-1\.md: epic "..\/x" is not a work id/,
    );
    git(other, "push", "-q", "origin", "--delete", "cupola/shared-lists-v2-api-fix-1");

    // Every spec done: the epic's own run on its epic branch accepts it and opens the release.
    merged("cupola/shared-lists-api-fix-1", 9);
    expect(await cupola(dir, "status", "shared-lists")).toMatchObject({
      status: "accepting",
      turn: "ai",
      next: { command: "cupola-epic-run shared-lists" },
    });
    await expect(cupola(dir, "worktree", "lists", "--epic-branch")).rejects.toThrow(
      /epic\/lists is not on origin/,
    );
    const hub = (await cupola(dir, "worktree", "shared-lists", "--epic-branch")).path as string;
    expect(git(hub, "branch", "--show-current")).toBe("epic/shared-lists");
    git(hub, "checkout", "-q", "--", ".");
    // The epic branch moves on (a spec merged into it): asking again catches the worktree up.
    const elsewhere = join(base, "elsewhere");
    execFileSync("git", ["clone", "-q", "-b", "epic/shared-lists", remote, elsewhere], {
      stdio: "ignore",
    });
    git(elsewhere, "config", "user.email", "sam@example.com");
    git(elsewhere, "config", "user.name", "Sam");
    writeFileSync(join(elsewhere, "merged.txt"), "a spec\n");
    git(elsewhere, "add", ".");
    git(elsewhere, "commit", "-qm", "spec merged");
    git(elsewhere, "push", "-q");
    await cupola(dir, "worktree", "shared-lists", "--epic-branch");
    expect(readFileSync(join(hub, "merged.txt"), "utf8")).toBe("a spec\n");
    const accept = await cupola(hub, "run", "next", "shared-lists");
    expect(accept).toMatchObject({
      phase: "accept",
      skill: "cupola-epic-accept",
      given: { work: { kind: "epic", mode: "epic" }, epic: ".cupola/epics/shared-lists/epic.md" },
    });
    // A wrong composition stops the check with a card: the epic waits for the human with a decision.
    const cardDir = join(hub, ".cupola", "runs", "shared-lists", "cards");
    mkdirSync(cardDir, { recursive: true });
    writeFileSync(
      join(cardDir, "1-composition.md"),
      "---\nkind: card\nmethod: 1\ncard: 1\ntype: direction\noptions:\n  A: revise-epic\n  B: abort\nanswer:\n---\n\n# Revise?\n",
    );
    git(hub, "add", ".");
    git(hub, "commit", "-qm", "card");
    git(hub, "push", "-q");
    expect(await cupola(dir, "status", "shared-lists")).toMatchObject({
      status: "awaiting-decision",
      gate: null,
      cards: [1],
      next: { command: "cupola-decide shared-lists" },
    });
    git(hub, "rm", "-q", "-r", ".cupola/runs/shared-lists/cards");
    git(hub, "commit", "-qm", "no card after all");
    git(hub, "push", "-q");
    writeFileSync(
      join(hub, accept.given.outcome),
      JSON.stringify({ phase: "accept", result: "done", note: "3 checks passed" }),
    );
    await cupola(hub, "run", "record", "shared-lists", "--outcome", accept.given.outcome);
    const open = await cupola(hub, "run", "next", "shared-lists");
    expect(open.phase).toBe("open-release");
    await cupola(
      hub,
      "change",
      "open",
      "shared-lists",
      "--title",
      "Release shared-lists",
      "--body-file",
      join(base, "body.md"),
    );
    expect(host.changes.get("epic/shared-lists")).toMatchObject({ base: "main", draft: true });
    writeFileSync(
      join(hub, open.given.outcome),
      JSON.stringify({ phase: "open-release", result: "done", note: "release opened" }),
    );
    await cupola(hub, "run", "record", "shared-lists", "--outcome", open.given.outcome);
    expect((await cupola(hub, "run", "next", "shared-lists")).stopped).toBe("release");
    writeFileSync(join(base, "release.md"), "## Release\n\n- Merge it.\n");
    await cupola(hub, "run", "finish", "shared-lists", "--body-file", join(base, "release.md"));
    expect(await cupola(dir, "status", "shared-lists")).toMatchObject({
      status: "awaiting-release",
      turn: "human",
      gate: "release",
      next: { command: "cupola-complete shared-lists" },
    });
    merged("epic/shared-lists", 10, "main");
    expect((await cupola(dir, "status", "shared-lists")).status).toBe("done");
  }, 60_000); // many git and push operations: slower on CI
});

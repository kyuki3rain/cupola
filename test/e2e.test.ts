import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { candidatesOf, checkProfile, parseProfile, pushLock } from "../src/e2e.js";
import { main } from "../src/main.js";
import { fakeHost } from "./fake-host.js";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

const PROFILE = `---
kind: e2e
method: 1
components: [api]
---

# E2E profile

- **api** — emulator for most checks, the shared staging for the rest.

<!-- precise layer -->

## Environments

### api.local
The local emulator.
- kind: emulator
- covers: lib、\`ui\` — the service bundles them (both)
- target: \`--local\`

### api.staging
The shared staging environment.
- kind: shared
- pool: staging

### api.staging-2
A second staging environment.
- kind: shared
- pool: staging

### api.mail
The shared mail sink.
- kind: shared

## Forbidden

- api: production — real users
`;

describe("the e2e profile", () => {
  it("is read for each environment's kind and pool, and linted", () => {
    const profile = parseProfile(PROFILE);
    expect(profile.environments.map((e) => [e.id, e.kind, e.pool])).toEqual([
      ["api.local", "emulator", undefined],
      ["api.staging", "shared", "staging"],
      ["api.staging-2", "shared", "staging"],
      ["api.mail", "shared", undefined],
    ]);
    expect(profile.environments[0]?.covers).toEqual(["lib", "ui"]);
    expect(candidatesOf(profile, "api.local")).toEqual([]);
    expect(candidatesOf(profile, "pool:staging")?.map((e) => e.id)).toEqual([
      "api.staging",
      "api.staging-2",
    ]);
    expect(candidatesOf(profile, "api.prod")).toBeUndefined();
    expect(checkProfile(PROFILE, ["api", "lib", "ui"])).toEqual([]);
    const bad = PROFILE.replace("- kind: emulator", "- kind: cloud\n- pool: x")
      .replace("### api.staging-2", "### web.staging")
      .replace("### api.mail", "### Mail sink");
    expect(checkProfile(bad, ["api", "lib"]).map((p) => p.message)).toEqual([
      "Mail: an environment's heading is `### <component>.<environment>`",
      "api.local: kind must be one of emulator, isolated, shared",
      "api.local: only a shared environment has a pool",
      "api.local: covers ui, which is not a configured component",
      "web.staging: web is not a configured component",
    ]);
  });
});

const ID = "share-email-case-sensitive";
const AREA = `---
kind: behavior-area
method: 1
area: sharing
component: api
summary: Owners share lists
---

# Sharing

## What users do here

Owners share lists by email.

<!-- precise layer -->

### sharing.same-address-shares-once

Sharing again with the same address gives the existing share.

- origin: catalog catalog-api-sharing
- verified: e2e
`;
const FIX = `---
kind: fix
method: 1
id: ${ID}
component: api
restores: [sharing.same-address-shares-once]
filed: 2026-11-20
filed-by: cupola-intake
---

# Sharing twice gives two shares
`;

describe("a shared e2e environment", () => {
  it("is locked for the checks, waited for while another work holds it, and released", async () => {
    const base = mkdtempSync(join(tmpdir(), "cupola-e2e-"));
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
        components: [{ name: "api", role: "API" }],
        host: { kind: "github" },
        tracker: { kind: "files" },
        engine: { kind: "cc-sdd" },
        review: { reviewer: "subagent" },
      }),
    );
    mkdirSync(join(dir, ".cupola/behavior/api"), { recursive: true });
    writeFileSync(join(dir, ".cupola/behavior/api", "sharing.md"), AREA);
    mkdirSync(join(dir, ".kiro", "steering"), { recursive: true });
    writeFileSync(join(dir, ".kiro", "steering", "e2e.md"), PROFILE);
    git(dir, "add", ".");
    git(dir, "commit", "-qm", "init");
    git(dir, "push", "-q", "origin", "HEAD:main");
    git(dir, "remote", "set-head", "origin", "main");
    const host = fakeHost();
    const cupola = async (cwd: string, session: string, ...argv: string[]) => {
      const out: string[] = [];
      const code = await main([...argv, "--json"], {
        out: (l) => out.push(l),
        err: (l) => out.push(l),
        cwd,
        env: { CUPOLA_SESSION: session },
        host: () => host,
      });
      if (code !== 0) throw new Error(out.join("\n"));
      return JSON.parse(out.join("\n"));
    };
    const w = (await cupola(dir, "s1", "worktree", ID)).path as string;
    mkdirSync(join(w, ".cupola", "specs"), { recursive: true });
    writeFileSync(join(w, ".cupola", "specs", `${ID}.md`), FIX);
    git(w, "add", ".");
    git(w, "commit", "-qm", "fix: file");
    writeFileSync(join(base, "b.md"), "## Needs confirmation\n\nIn progress.\n");
    await cupola(
      w,
      "s1",
      "change",
      "open",
      ID,
      "--title",
      "Fix",
      "--body-file",
      join(base, "b.md"),
    );
    const record = (session: string, outcome: Record<string, unknown>) => {
      const file = join(w, ".cupola", "runs", ID, "outcome.json");
      writeFileSync(file, JSON.stringify({ note: "ok", ...outcome }));
      return cupola(w, session, "run", "record", ID, "--outcome", file);
    };
    for (;;) {
      const n = await cupola(w, "s1", "run", "next", ID);
      if (n.phase === "e2e") {
        expect(n.given.e2e).toBe(".kiro/steering/e2e.md");
        expect(n.given.locks).toBeUndefined();
        break;
      }
      await record("s1", { phase: n.phase, result: "done" });
    }

    // Someone else's spec holds the whole pool: the plan is recorded, and the run waits.
    for (const env of ["api.staging", "api.staging-2"]) {
      await pushLock(dir, {
        kind: "lock",
        method: 1,
        id: `other-${env.length}`,
        environment: env,
        work: "other-spec",
        phase: "e2e",
        who: "sam@example.com",
        session: "s9",
        since: "2026-11-20T09:00:00Z",
        cli: "0.0.0",
      });
    }
    // An environment the profile does not have is refused when recorded.
    await expect(
      record("s1", { phase: "e2e", result: "needs-environment", environments: ["staging"] }),
    ).rejects.toThrow("staging is neither an environment nor a pool");
    expect(
      await record("s1", {
        phase: "e2e",
        result: "needs-environment",
        environments: ["api.mail", "pool:staging"],
      }),
    ).toEqual({ continue: true });
    const waiting = await cupola(w, "s1", "run", "next", ID);
    expect(waiting.stopped).toBe("waiting");
    expect(waiting.note).toContain("api.staging is in use by other-spec");
    // All or none: the free one it took is given back while it waits.
    expect(git(dir, "ls-remote", "origin", "refs/cupola/locks/*")).not.toContain("api.mail");
    expect(await cupola(dir, "s1", "status", ID)).toMatchObject({
      status: "waiting",
      turn: "ai",
    });

    // `cupola locks` lists who holds each, since when, and the id to take it over.
    const listed = await cupola(dir, "s1", "locks", "api");
    expect(listed.locks.map((l: { environment: string }) => l.environment)).toEqual([
      "api.staging",
      "api.staging-2",
    ]);
    expect(listed.locks[0]).toMatchObject({
      component: "api",
      repo: "acme/app",
      work: "other-spec",
      phase: "e2e",
      who: "sam@example.com",
      session: "s9",
      since: "2026-11-20T09:00:00Z",
      id: "other-11",
    });
    expect(listed.locks[0].ago).toMatch(/ ago$/);
    await expect(cupola(dir, "s1", "locks", "web")).rejects.toThrow("not a component");
    const text: string[] = [];
    await main(["locks"], { out: (l) => text.push(l), err: () => {}, cwd: dir, env: {} });
    expect(text[0]).toMatch(
      /^api\.staging: other-spec \(e2e\), sam@example\.com, session s9, since 2026-11-20T09:00:00Z \(.+ ago\); .*--take-over other-11$/,
    );

    // That session ended: the lock is taken over, and the checks run on it.
    const taken = await cupola(w, "s2", "run", "next", ID, "--take-over", "other-11");
    expect(taken).toMatchObject({ phase: "e2e", given: { locks: ["api.mail", "api.staging"] } });
    const ref = git(dir, "ls-remote", "origin", "refs/cupola/locks/api.staging");
    git(dir, "fetch", "-q", "origin", "refs/cupola/locks/api.staging");
    const lock = JSON.parse(git(dir, "log", "-1", "--format=%B", ref.split("\t")[0] ?? ""));
    expect(lock).toMatchObject({ environment: "api.staging", work: ID, session: "s2" });
    const events = () =>
      (
        JSON.parse(readFileSync(join(w, ".cupola", "runs", ID, "record.json"), "utf8")).events as {
          what: string;
        }[]
      ).map((e) => e.what);
    expect(events()).toContain("lock-taken-over");

    // The profile loses the mail sink while the run holds it: the phase is given again to plan
    // again, holding nothing.
    writeFileSync(
      join(w, ".kiro", "steering", "e2e.md"),
      PROFILE.replace(/### api\.mail[\s\S]*$/, ""),
    );
    git(w, "commit", "-qam", "e2e: no mail sink");
    const again = await cupola(w, "s2", "run", "next", ID);
    expect(again.phase).toBe("e2e");
    expect(again.given.locks).toBeUndefined();
    expect(events()).toContain("replan");
    expect(git(dir, "ls-remote", "origin", "refs/cupola/locks/*")).not.toMatch(
      /api\.mail|api\.staging\n/,
    );
    await record("s2", {
      phase: "e2e",
      result: "needs-environment",
      environments: ["pool:staging"],
    });
    expect((await cupola(w, "s2", "run", "next", ID)).given.locks).toEqual(["api.staging"]);

    // Recording the checks releases it; the other lock is not this run's to release.
    expect(await record("s2", { phase: "e2e", result: "done" })).toEqual({ continue: true });
    const left = git(dir, "ls-remote", "origin", "refs/cupola/locks/*");
    expect(left).not.toContain("refs/cupola/locks/api.staging\n");
    expect(left).not.toContain("api.mail");
    expect(git(dir, "ls-remote", "origin", "refs/cupola/locks/*")).toContain(
      "refs/cupola/locks/api.staging-2",
    );
    expect((await cupola(w, "s2", "run", "next", ID)).stopped).toBe("acceptance");
  }, 60_000); // many git and push operations: slower on CI
});

import { mkdirSync, writeFileSync } from "node:fs";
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

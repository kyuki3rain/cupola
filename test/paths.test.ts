import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_PATHS, parseConfig, pathsAt } from "../src/config.js";
import { fsTree } from "../src/tree.js";
import { findSpecDocument } from "../src/work.js";

const config = {
  version: 1,
  language: "en",
  hub: "acme/project",
  components: [
    { name: "api", repo: "acme/api", role: "API" },
    { name: "web", repo: "acme/web", role: "Web" },
  ],
  host: { kind: "github" },
  tracker: { kind: "files" },
  engine: { kind: "cc-sdd" },
  review: { reviewer: "subagent" },
};

describe("a fix's document", () => {
  it("is at the repository's root, and names a component of that repository", async () => {
    const root = mkdtempSync(join(tmpdir(), "cupola-paths-"));
    mkdirSync(join(root, ".cupola", "specs"), { recursive: true });
    writeFileSync(
      join(root, ".cupola", "specs", "web-typo.md"),
      "---\nkind: fix\nmethod: 1\nid: web-typo\ncomponent: web\n---\n",
    );
    const parsed = parseConfig(JSON.stringify(config));
    expect(await findSpecDocument(fsTree(root), parsed, "web-typo", "acme/web")).toMatchObject({
      kind: "fix",
      component: "web",
      path: ".cupola/specs/web-typo.md",
    });
    await expect(findSpecDocument(fsTree(root), parsed, "web-typo", "acme/api")).rejects.toThrow(
      ".cupola/specs/web-typo.md: component web is in acme/web, not acme/api",
    );
  });
});

describe("the paths of a repository", () => {
  it("are the defaults without a configuration, and an invalid one is an error", async () => {
    const root = mkdtempSync(join(tmpdir(), "cupola-paths-"));
    expect(await pathsAt(root)).toEqual(DEFAULT_PATHS);
    mkdirSync(join(root, ".cupola"));
    writeFileSync(
      join(root, ".cupola", "config.json"),
      JSON.stringify({ ...config, paths: { epics: ".kiro/epics" } }),
    );
    await expect(pathsAt(root)).rejects.toThrow("is invalid");
  });
});

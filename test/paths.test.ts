import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_PATHS, pathsAt } from "../src/config.js";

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
};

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

import { describe, expect, it } from "vitest";
import { ConfigError, parseConfig, resolveComponents } from "../src/config.js";

const base = {
  version: 1,
  language: "ja",
  hub: "acme/acme",
  components: [
    { name: "api", path: "services/api", role: "API and infrastructure" },
    { name: "web", path: "apps/web", role: "Web UI" },
  ],
  host: { kind: "github" },
  tracker: { kind: "github-issues" },
};

const parse = (value: unknown) => parseConfig(JSON.stringify(value));

function problems(value: unknown): string[] {
  try {
    parse(value);
  } catch (error) {
    if (error instanceof ConfigError) return error.problems;
    throw error;
  }
  throw new Error("expected the configuration to be rejected");
}

describe("parseConfig", () => {
  it("accepts a full example and fills documented defaults", () => {
    const config = parse(base);
    expect(config.verification.test_reports).toEqual([]);
    expect(config.trust.logins).toEqual([]);
    expect(config.documents).toBe("repositories");
    expect(config.paths.behavior).toBe(".cupola/behavior");
  });

  it("rejects the keys of the method it replaced, saying which", () => {
    const old = problems({
      ...base,
      engine: { kind: "cc-sdd" },
      review: { reviewer: "copilot" },
      run: { max_parallel: 3 },
      models: {},
      board: { kind: "github-projects" },
    });
    for (const key of ["engine", "review", "run", "models", "board"])
      expect(
        old.some((p) => p.includes(`"${key}"`)),
        key,
      ).toBe(true);
  });

  it("accepts components in several repositories", () => {
    const config = parse({
      ...base,
      hub: "acme/acme-project",
      components: [
        { name: "core", repo: "acme/acme-core", role: "API" },
        { name: "web", repo: "acme/acme-web", role: "Web UI" },
      ],
    });
    expect(resolveComponents(config).map((c) => `${c.repo}:${c.path}`)).toEqual([
      "acme/acme-core:.",
      "acme/acme-web:.",
    ]);
  });

  it("resolves a component without repo or path to the hub's root", () => {
    const config = parse({ ...base, components: [{ name: "app", role: "Everything" }] });
    expect(resolveComponents(config)).toEqual([
      { name: "app", role: "Everything", repo: "acme/acme", path: "." },
    ]);
  });

  it("rejects invalid JSON", () => {
    expect(() => parseConfig("{")).toThrow(/not valid JSON/);
  });

  it("rejects unknown keys instead of ignoring them", () => {
    expect(problems({ ...base, trackr: { kind: "files" } })).toEqual([
      expect.stringContaining("trackr"),
    ]);
  });

  it("rejects an unsupported tracker", () => {
    expect(problems({ ...base, tracker: { kind: "jira" } })[0]).toMatch(/^tracker\.kind/);
  });

  it("rejects a component declared twice", () => {
    const dup = { name: "api", path: "other", role: "x" };
    expect(problems({ ...base, components: [...base.components, dup] })).toEqual([
      expect.stringMatching(/^components\.2\.name: component "api" is declared twice/),
    ]);
  });

  it("rejects two components at the same place", () => {
    const same = { name: "api2", path: "./services/api/", role: "x" };
    expect(problems({ ...base, components: [...base.components, same] })).toEqual([
      expect.stringMatching(/^components\.2\.path: another component already lives at/),
    ]);
  });

  it.each(["../other", "a/../../other", "/abs/path", "C:/work", "apps\\web"])(
    "rejects a component path that leaves the repository: %s",
    (path) => {
      expect(problems({ ...base, components: [{ name: "app", path, role: "x" }] })[0]).toMatch(
        /^components\.0\.path: must be a relative path inside the repository/,
      );
    },
  );

  it("normalizes component paths that stay inside the repository", () => {
    const config = parse({
      ...base,
      components: [
        { name: "a", path: "./apps//web/", role: "x" },
        { name: "b", path: "apps/x/../api", role: "x" },
      ],
    });
    expect(resolveComponents(config).map((c) => c.path)).toEqual(["apps/web", "apps/api"]);
  });

  it("rejects a component name that is not kebab-case", () => {
    expect(problems({ ...base, components: [{ name: "Api", role: "x" }] })[0]).toMatch(
      /kebab-case/,
    );
  });
});

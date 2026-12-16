import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/main.js";

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), "cupola-install-"));
  execFileSync("git", ["init", "-q", dir]);
  execFileSync("git", ["remote", "add", "origin", "git@github.com:Acme/shop-api.git"], {
    cwd: dir,
  });
  return dir;
}

async function cupola(cwd: string, ...argv: string[]) {
  const out: string[] = [];
  const code = await main([...argv, "--json"], {
    out: (l) => out.push(l),
    err: () => {},
    cwd,
    env: {},
    engine: fakeEngine,
  });
  return { code, json: JSON.parse(out.join("\n")) };
}

/** cc-sdd as it writes its files, without running npx. */
const KIRO_IMPL = ".claude/skills/kiro-impl/SKILL.md";
const ENGINE_RAW = "---\nname: kiro-impl\ndisable-model-invocation: true\n---\n\n# kiro-impl\n";
async function fakeEngine(language: string) {
  return [
    { path: KIRO_IMPL, content: ENGINE_RAW },
    {
      path: ".claude/skills/kiro-discovery/SKILL.md",
      content: "---\nname: kiro-discovery\ndisable-model-invocation: true\n---\n",
    },
    {
      path: ".kiro/settings/templates/specs/design.md",
      content: `# Design (${language})\n\n## Architecture\n`,
    },
    { path: ".kiro/settings/templates/specs/requirements.md", content: "# Requirements\n" },
  ];
}

const SKILL = join(".claude", "skills", "cupola-run", "SKILL.md");
const read = (dir: string, path: string) => readFileSync(join(dir, path), "utf8");

describe("cupola init", () => {
  it("writes a configuration from origin and installs the skills, the CLAUDE.md section, and principles", async () => {
    const dir = repo();
    writeFileSync(join(dir, "CLAUDE.md"), "# Shop API\n\nOur own notes.\n");
    const { code, json } = await cupola(
      dir,
      "init",
      "--component",
      "api:services/api:HTTP API",
      "--language",
      "ja",
    );
    expect(code).toBe(0);
    expect(JSON.parse(read(dir, ".cupola/config.json"))).toMatchObject({
      language: "ja",
      hub: "acme/shop-api",
      components: [{ name: "api", path: "services/api", role: "HTTP API" }],
    });
    expect(json.written).toEqual(
      expect.arrayContaining([SKILL, "CLAUDE.md", ".kiro/steering/principles.md"]),
    );
    expect(read(dir, "CLAUDE.md")).toMatch(
      /^# Shop API\n\nOur own notes\.\n\n<!-- cupola:begin[\s\S]*<!-- cupola:end -->\n$/,
    );
    const manifest = JSON.parse(read(dir, ".cupola/manifest.json"));
    expect(manifest.files[SKILL]).toMatchObject({ owner: "cupola" });
    expect((await cupola(dir, "doctor")).json.ok).toBe(true);
  });

  it("installs one agent per worker, set up from workers in the configuration", async () => {
    const dir = repo();
    expect((await cupola(dir, "init", "--hub", "acme/shop-api")).code).toBe(0);
    const agent = (w: string) => read(dir, `.claude/agents/cupola-${w}.md`);
    // By default the operator is small and compacts early, the builder runs on another model than the
    // judge, and the judge takes the session's.
    expect(agent("operator")).toMatch(
      /^---\nname: cupola-operator\n[\s\S]*\nmodel: haiku\nautoCompactWindow: 100000\n---\n/,
    );
    expect(agent("judge")).toMatch(/^---\nname: cupola-judge\n/);
    expect(agent("judge")).not.toMatch(/\nmodel:|autoCompactWindow/);
    expect(agent("builder")).toMatch(/\nmodel: sonnet\n---/);
    expect(
      JSON.parse(read(dir, ".cupola/manifest.json")).files[".claude/agents/cupola-judge.md"],
    ).toMatchObject({ owner: "cupola" });

    const config = JSON.parse(read(dir, ".cupola/config.json"));
    config.workers = { judge: { model: "opus" }, operator: { model: "sonnet" } };
    writeFileSync(join(dir, ".cupola/config.json"), JSON.stringify(config));
    const { code, json } = await cupola(dir, "update");
    expect(code).toBe(0);
    expect(json.written).toEqual(
      expect.arrayContaining([
        ".claude/agents/cupola-judge.md",
        ".claude/agents/cupola-operator.md",
      ]),
    );
    expect(agent("judge")).toMatch(/\nmodel: opus\n---/);
    // A worker that is named takes only what is given: no compaction setting is carried over.
    expect(agent("operator")).toMatch(/\nmodel: sonnet\n---/);
    expect(agent("builder")).toMatch(/\nmodel: sonnet\n---/);
  });

  it("warns when the judge and the builder run on the same model", async () => {
    const dir = repo();
    expect((await cupola(dir, "init")).code).toBe(0);
    const same = (warnings: string[]) => warnings.filter((w) => /run on the same model/.test(w));
    expect(same((await cupola(dir, "doctor")).json.warnings)).toEqual([]);
    const config = JSON.parse(read(dir, ".cupola/config.json"));
    config.workers = { builder: {} };
    writeFileSync(join(dir, ".cupola/config.json"), JSON.stringify(config));
    expect(same((await cupola(dir, "doctor")).json.warnings)).toEqual([
      expect.stringMatching(
        /^workers\.judge and workers\.builder run on the same model \(the session's\)/,
      ),
    ]);
  });

  it("refuses a compaction window Claude Code would not take", async () => {
    const dir = repo();
    await cupola(dir, "init", "--hub", "acme/shop-api");
    const config = JSON.parse(read(dir, ".cupola/config.json"));
    config.workers = { operator: { compact_window: 50000 } };
    writeFileSync(join(dir, ".cupola/config.json"), JSON.stringify(config));
    expect((await cupola(dir, "update")).code).not.toBe(0);
  });

  it("names the default component in kebab case", async () => {
    const base = mkdtempSync(join(tmpdir(), "cupola-install-"));
    const dir = join(base, "My_Repo");
    execFileSync("git", ["init", "-q", dir]);
    await cupola(dir, "init", "--hub", "acme/my-repo");
    expect(JSON.parse(read(dir, ".cupola/config.json")).components).toEqual([
      { name: "my-repo", role: "the whole repository" },
    ]);
  });

  it("installs the ADR template only in the hub", async () => {
    const dir = repo(); // origin is acme/shop-api
    mkdirSync(join(dir, ".cupola"));
    writeFileSync(
      join(dir, ".cupola", "config.json"),
      JSON.stringify({
        version: 1,
        language: "en",
        hub: "acme/shop-project",
        components: [{ name: "api", repo: "acme/shop-api", role: "API" }],
        host: { kind: "github" },
        tracker: { kind: "github-issues" },
      }),
    );
    expect((await cupola(dir, "update")).code).toBe(0);
    expect(existsSync(join(dir, ".cupola/adr", "TEMPLATE.md"))).toBe(false);
    expect(existsSync(join(dir, SKILL))).toBe(true);
    const hub = repo();
    await cupola(hub, "init");
    expect(existsSync(join(hub, ".cupola/adr", "TEMPLATE.md"))).toBe(true);
  });

  it("installs every skill of the package, the new flow's set among them, and serves the templates", async () => {
    const dir = repo();
    await cupola(dir, "init");
    const packaged = readdirSync(join(import.meta.dirname, "..", "skills"));
    for (const skill of [
      "cupola",
      "cupola-epic",
      "cupola-run",
      "cupola-talk",
      "cupola-phase-light",
      "cupola-resolve",
      "cupola-adr",
      "cupola-init",
      "cupola-e2e-setup",
    ])
      expect(packaged, skill).toContain(skill);
    for (const skill of packaged)
      expect(existsSync(join(dir, ".claude", "skills", skill, "SKILL.md")), skill).toBe(true);
    // Templates of the new flow are served by the CLI from the package, not copied into the project.
    const out: string[] = [];
    const code = await main(["epic", "template"], {
      out: (l) => out.push(l),
      err: () => {},
      cwd: dir,
      env: {},
    });
    expect(code).toBe(0);
    expect(out.join("\n")).toMatch(/^---/);
  });

  it("refuses to overwrite a configuration", async () => {
    const dir = repo();
    await cupola(dir, "init");
    expect((await cupola(dir, "init")).json.error).toMatch(/exists/);
  });
});

describe("cupola update", () => {
  it("is what doctor points to for a managed file edited here or removed", async () => {
    const dir = repo();
    await cupola(dir, "init");
    expect(
      ((await cupola(dir, "doctor")).json.warnings as string[]).filter((w) =>
        /edited here|is missing/.test(w),
      ),
    ).toEqual([]);
    writeFileSync(join(dir, SKILL), "Our own run.\n");
    rmSync(join(dir, ".claude", "skills", "cupola-phase-review", "SKILL.md"));
    expect((await cupola(dir, "doctor")).json.warnings).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^\.claude\/skills\/cupola-run\/SKILL\.md was edited here/),
        expect.stringMatching(/^\.claude\/skills\/cupola-phase-review\/SKILL\.md is missing/),
      ]),
    );
  });

  it("changes nothing on a second run", async () => {
    const dir = repo();
    await cupola(dir, "init");
    expect((await cupola(dir, "update")).json).toMatchObject({ written: [], conflicts: [] });
  });

  it("keeps the project's steering and a local edit that Cupola did not also change", async () => {
    const dir = repo();
    await cupola(dir, "init");
    writeFileSync(join(dir, ".kiro", "steering", "principles.md"), "ours\n");
    writeFileSync(join(dir, SKILL), "edited here\n");
    const r = (await cupola(dir, "update")).json;
    expect(r.kept).toEqual(expect.arrayContaining([SKILL, ".kiro/steering/principles.md"]));
    expect(read(dir, SKILL)).toBe("edited here\n");
    expect(read(dir, ".kiro/steering/principles.md")).toBe("ours\n");
  });

  it("stops when a file changed both here and in Cupola, until the human chooses", async () => {
    const dir = repo();
    await cupola(dir, "init");
    const path = join(dir, ".cupola", "manifest.json");
    const manifest = JSON.parse(readFileSync(path, "utf8"));
    manifest.files[SKILL].sha256 = "0".repeat(64); // as if an older Cupola had installed something else
    writeFileSync(path, JSON.stringify(manifest));
    writeFileSync(join(dir, SKILL), "edited here\n");

    const stopped = await cupola(dir, "update");
    expect(stopped.code).toBe(1);
    expect(stopped.json).toMatchObject({ conflicts: [SKILL], written: [] });

    expect((await cupola(dir, "update", "--keep", SKILL)).code).toBe(0);
    expect(read(dir, SKILL)).toBe("edited here\n");
    expect((await cupola(dir, "update")).code).toBe(0); // the choice holds on later updates
    expect(read(dir, SKILL)).toBe("edited here\n");

    writeFileSync(
      path,
      JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), files: { ...manifest.files } }),
    );
    expect((await cupola(dir, "update", "--take-new", SKILL)).code).toBe(0);
    expect(read(dir, SKILL)).toMatch(/^---\nname: cupola-run/);
  });

  it("takes a directory for the choice: every conflicting file under it", async () => {
    const dir = repo();
    await cupola(dir, "init");
    const path = join(dir, ".cupola", "manifest.json");
    const manifest = JSON.parse(readFileSync(path, "utf8"));
    manifest.files[SKILL].sha256 = "0".repeat(64);
    writeFileSync(path, JSON.stringify(manifest));
    writeFileSync(join(dir, SKILL), "edited here\n");
    expect((await cupola(dir, "update", "--take-new", ".claude/skill")).code).toBe(1); // not a prefix of a name
    expect((await cupola(dir, "update", "--take-new", ".claude/skills/")).code).toBe(0);
    expect(read(dir, SKILL)).toMatch(/^---\nname: cupola-run/);
  });

  it("replaces only the marked section of CLAUDE.md", async () => {
    const dir = repo();
    await cupola(dir, "init");
    const claude = read(dir, "CLAUDE.md");
    writeFileSync(join(dir, "CLAUDE.md"), `${claude}\n## Ours\n\nkept\n`);
    await cupola(dir, "update");
    expect(read(dir, "CLAUDE.md")).toContain("## Ours\n\nkept");
  });

  it("asks for init first", async () => {
    const dir = repo();
    expect((await cupola(dir, "update")).json.error).toMatch(/cupola init/);
    expect(existsSync(join(dir, ".cupola", "manifest.json"))).toBe(false);
  });
});

describe("the cc-sdd engine", () => {
  it("installs cc-sdd's skills and settings with Cupola's patch, in English whatever the language, and records the engine", async () => {
    const dir = repo();
    const { json } = await cupola(dir, "init", "--language", "ja");
    expect(json.written).toEqual(
      expect.arrayContaining([KIRO_IMPL, ".kiro/settings/templates/specs/design.md"]),
    );
    expect(read(dir, KIRO_IMPL)).toContain("disable-model-invocation: false");
    const design = read(dir, ".kiro/settings/templates/specs/design.md");
    expect(design).toMatch(/^# Design \(en\)\n\n<!-- cupola:begin design-contract-and-catalog -->/);
    expect(design).toMatch(/<!-- cupola:end -->\n\n## Architecture\n$/);
    expect(read(dir, ".kiro/settings/templates/specs/requirements.md")).toMatch(
      /^# Requirements\n\n<!-- cupola:begin requirements-cupola-sections -->[\s\S]*## Assumptions/,
    );
    const manifest = JSON.parse(read(dir, ".cupola/manifest.json"));
    expect(manifest.engine).toEqual({ kind: "cc-sdd", version: "3.1.0", language: "en" });
    expect(manifest.files[KIRO_IMPL]).toMatchObject({
      owner: "engine-patched",
      patches: ["invoke-kiro-impl", "kiro-impl-workers"],
    });
    expect((await cupola(dir, "update")).json).toMatchObject({ written: [], conflicts: [] });
    expect((await cupola(dir, "doctor")).json.warnings).not.toEqual(
      expect.arrayContaining([expect.stringMatching(/spec engine/)]),
    );
  });

  it("adopts a cc-sdd installed by hand, and keeps a real local edit as a conflict", async () => {
    const dir = repo();
    // As a project has it after running cc-sdd itself.
    for (const f of await fakeEngine("en")) {
      mkdirSync(join(dir, f.path, ".."), { recursive: true });
      writeFileSync(join(dir, f.path), f.content);
    }
    writeFileSync(join(dir, ".kiro/settings/templates/specs/design.md"), "# Ours\n");
    const first = await cupola(dir, "init");
    // Nothing is written until every conflict is chosen.
    expect(first.json.written).toEqual([]);
    expect(first.json.conflicts).toEqual([".kiro/settings/templates/specs/design.md"]);
    const kept = await cupola(dir, "update", "--keep", ".kiro/settings/templates/specs/design.md");
    expect(kept.code).toBe(0);
    // cc-sdd's own text is not a local edit: it is replaced by the patched one.
    expect(kept.json.written).toContain(KIRO_IMPL);
    expect(read(dir, KIRO_IMPL)).toContain("disable-model-invocation: false");
    expect(read(dir, ".kiro/settings/templates/specs/design.md")).toBe("# Ours\n");
  });

  it("stops when a patch's anchor is gone", async () => {
    const dir = repo();
    const out: string[] = [];
    await main(["init", "--json"], {
      out: (l) => out.push(l),
      err: () => {},
      cwd: dir,
      env: {},
      engine: async (l) =>
        (await fakeEngine(l)).map((f) =>
          f.path === KIRO_IMPL ? { ...f, content: "# changed upstream\n" } : f,
        ),
    });
    expect(JSON.parse(out.join("\n")).error).toMatch(
      /patch invoke-kiro-impl: .*no longer contains/,
    );
  });
});

describe("the cc-sdd engine's edges", () => {
  it("takes a language cc-sdd cannot write: the engine runs in English", async () => {
    const dir = repo();
    expect((await cupola(dir, "init", "--language", "pt-BR")).json.error).toBeUndefined();
    expect(JSON.parse(read(dir, ".cupola/config.json")).language).toBe("pt-BR");
  });

  it("records no patch on a file kept against it, and doctor says the skill is not invocable", async () => {
    const dir = repo();
    mkdirSync(join(dir, ".claude/skills/kiro-impl"), { recursive: true });
    writeFileSync(join(dir, KIRO_IMPL), `${ENGINE_RAW}\nOur notes.\n`);
    expect((await cupola(dir, "init")).json.conflicts).toEqual([KIRO_IMPL]);
    expect((await cupola(dir, "update", "--keep", KIRO_IMPL)).code).toBe(0);
    const manifest = JSON.parse(read(dir, ".cupola/manifest.json"));
    expect(manifest.files[KIRO_IMPL].patches).toBeUndefined();
    expect((await cupola(dir, "doctor")).json.warnings).toEqual(
      expect.arrayContaining([expect.stringMatching(/kiro-impl cannot be invoked/)]),
    );
  });

  it("takes `$` in a replacement literally", async () => {
    const { applyPatch } = await import("../src/engine/cc-sdd.js");
    expect(
      applyPatch("cost x", { id: "p", file: "f", kind: "replace", from: "x", to: "$& and $$5" }),
    ).toBe("cost $& and $$5");
  });
});

describe("the cc-sdd engine's digest", () => {
  it("depends on each file's path and content, not on their order", async () => {
    const { digest } = await import("../src/engine/cc-sdd.js");
    const a = { path: "a", content: "x" };
    const b = { path: "b", content: "y" };
    expect(digest([a, b])).toBe(digest([b, a]));
    expect(digest([a, b])).not.toBe(digest([a, { ...b, content: "z" }]));
    expect(digest([{ path: "ab", content: "" }])).not.toBe(digest([{ path: "a", content: "b" }]));
  });
});

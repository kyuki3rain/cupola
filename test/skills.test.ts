import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ACCEPT_SKILL, PHASES, skillOf } from "../src/core/phases.js";
import { parseFrontMatter } from "../src/frontmatter.js";
import { main } from "../src/main.js";
import { templateKinds } from "../src/templates.js";

const dir = join(import.meta.dirname, "..", "skills");
const skills = readdirSync(dir).map((name) => ({
  name,
  text: readFileSync(join(dir, name, "SKILL.md"), "utf8"),
}));

async function usage(): Promise<string> {
  const out: string[] = [];
  await main(["--help"], { out: (l) => out.push(l), err: () => {}, cwd: process.cwd() });
  return out.join("\n");
}

describe("skills", () => {
  it.each(skills)("$name has a name and a description", ({ name, text }) => {
    const { data } = parseFrontMatter(text);
    expect(data.name).toBe(name);
    expect(String(data.description ?? "").length).toBeGreaterThan(40);
  });

  it.each(skills)("$name uses only CLI commands that exist", async ({ text }) => {
    const help = await usage();
    // A command line of the help is `  <command> [<sub>|<sub>...] ...`; a second word that is not
    // a plain list of names (`<work>`, `[<about>]`, `--until`) takes anything.
    const subs = new Map<string, Set<string> | "any">();
    for (const line of help.split("\n")) {
      const m = /^ {2}([a-z]+)(?: ([a-z]+(?:\|[a-z]+)*)(?= ))?/.exec(line);
      if (!m?.[1]) continue;
      const known = subs.get(m[1]);
      if (!m[2]) subs.set(m[1], "any");
      else if (known !== "any") subs.set(m[1], new Set([...(known ?? []), ...m[2].split("|")]));
    }
    for (const [, cmd, sub] of text.matchAll(/`cupola ([a-z]+)(?: ([a-z]+))?/g)) {
      const known = subs.get(cmd ?? "");
      expect(known, `cupola ${cmd}`).toBeDefined();
      if (sub && known !== "any") expect(known?.has(sub), `cupola ${cmd} ${sub}`).toBe(true);
    }
  });

  it.each(skills)("$name names only templates the package serves", ({ text }) => {
    const kinds = templateKinds();
    for (const [, kind] of text.matchAll(/cupola template ([a-z0-9/<>-]+)/g)) {
      if (kind && !kind.includes("<")) expect(kinds.has(kind), kind).toBe(true);
    }
  });
});

describe("the new model's skills", () => {
  const names = new Set(skills.map((s) => s.name));
  const text = (name: string) => skills.find((s) => s.name === name)?.text ?? "";

  it("exist for every phase the CLI gives, for every kind of spec and for a catalog", () => {
    for (const mode of ["light", "full", "catalog"] as const)
      for (const phase of PHASES[mode])
        expect(names.has(skillOf(mode, phase)), `${mode}/${phase}`).toBe(true);
    expect(names.has(ACCEPT_SKILL)).toBe(true);
    expect(names.has("cupola-phase-reconcile")).toBe(true);
  });

  it("are all reached from the front door, which leaves nothing as not built", () => {
    const door = text("cupola");
    for (const route of [
      "cupola-case",
      "cupola-epic",
      "cupola-catalog",
      "cupola-operate",
      "cupola-talk",
      "cupola-run",
      "cupola-resolve",
      "cupola-adr",
      "cupola-init",
      "cupola-e2e-setup",
      "cupola-phase-reconcile",
    ])
      expect(door.includes(route), route).toBe(true);
    expect(door).not.toMatch(/not built/i);
    for (const name of ["cupola-run", "cupola-operate", "cupola-catalog"])
      expect(text(name), name).not.toMatch(/not built/i);
  });

  it("never ask in an execution skill, and end a report with where things stand and what comes next", () => {
    for (const name of ["cupola-catalog", "cupola-phase-catalog", "cupola-phase-reconcile"])
      expect(text(name), name).toMatch(/Never ask/i);
    for (const name of ["cupola-catalog", "cupola-operate", "cupola-phase-reconcile"]) {
      expect(text(name), name).toMatch(/Where things stand/);
      expect(text(name), name).toMatch(/\*Next\*/);
    }
  });
});

describe("the trial findings", () => {
  const text = (name: string) => skills.find((s) => s.name === name)?.text ?? "";

  it("make the spec phases and the review write and check a runnable `## How to try`", () => {
    for (const name of ["cupola-phase-light", "cupola-phase-spec", "cupola-phase-review"])
      expect(text(name), name).toContain("## How to try");
  });

  it("tell the epic skill to write a goal line per spec and to bring the checkout up to date", () => {
    expect(text("cupola-epic")).toContain("`goal`");
    expect(text("cupola-epic")).toContain("git pull --ff-only");
  });

  it("make the run keep one session name and report it", () => {
    expect(text("cupola-run")).toContain("**once for this epic run**");
  });
});

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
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
    const withSubcommands = new Set(["run", "change", "epic", "spec", "work"]);
    for (const [, cmd, sub] of text.matchAll(/`cupola ([a-z]+)(?: ([a-z]+))?/g)) {
      if (cmd && withSubcommands.has(cmd) && !sub) continue; // "the `cupola run` commands"
      const name = cmd && withSubcommands.has(cmd) ? `${cmd} ${sub}` : (cmd ?? "");
      expect(help.includes(`  ${name} `), `cupola ${name}`).toBe(true);
    }
  });

  it.each(skills)("$name uses only `cupola core` commands that exist", async ({ text }) => {
    const help = await usage();
    // `core a|b|c ...` lists commands; `core group x|y|z ...` lists a group's subcommands.
    const lines = help.split("\n").filter((l) => l.startsWith("  core "));
    const commands = lines.flatMap(
      (l) => /^ {2}core ([a-z|]+\|[a-z|]+) /.exec(l)?.[1]?.split("|") ?? [],
    );
    const groups = new Map(
      lines.flatMap((l) => {
        const m = /^ {2}core ([a-z]+) ([a-z]+(?:\|[a-z]+)*) /.exec(l);
        return m?.[1] && m[2] ? [[m[1], m[2].split("|")] as const] : [];
      }),
    );
    for (const [, sub, second] of text.matchAll(/`cupola core ([a-z]+)(?: ([a-z]+))?/g)) {
      if (groups.has(sub ?? "")) {
        if (second)
          expect(groups.get(sub ?? "")?.includes(second), `cupola core ${sub} ${second}`).toBe(
            true,
          );
      } else expect(commands.includes(sub ?? ""), `cupola core ${sub}`).toBe(true);
    }
  });

  it.each(skills)("$name names only templates the method serves", ({ text }) => {
    const kinds = templateKinds();
    for (const [, kind] of text.matchAll(/cupola template ([a-z0-9/<>-]+)/g)) {
      if (kind && !kind.includes("<")) expect(kinds.has(kind), kind).toBe(true);
    }
  });
});

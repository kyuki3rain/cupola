/** 今のシステムのシナリオ（.cupola/features/）。タグで決まりとつながる。 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseFeature, type Scenario } from "./formats.ts";
import { git, run, Stop } from "./run.ts";

export const FEATURES = ".cupola/features";
export interface Kept extends Scenario {
  file: string;
}

function read(file: string, text: string): Kept[] {
  try {
    return parseFeature(text).scenarios.map((s) => ({ ...s, file }));
  } catch (e) {
    throw new Stop(`${FEATURES}/${file} を Gherkin として読めません\n${e instanceof Error ? e.message : e}`);
  }
}

export function featuresIn(tree: string): Kept[] {
  const dir = join(tree, FEATURES);
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((f) => f.endsWith(".feature"))
    .sort()
    .flatMap((f) => read(f, readFileSync(join(dir, f), "utf8")));
}

export function featuresAt(tree: string, commit: string): Kept[] {
  return git(tree, "ls-tree", "-r", "--name-only", commit, `${FEATURES}/`)
    .split("\n")
    .filter((f) => f.endsWith(".feature"))
    .flatMap((f) => read(f.slice(FEATURES.length + 1), run("git", ["show", `${commit}:${f}`], tree).out));
}

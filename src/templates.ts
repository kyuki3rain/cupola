import { readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { METHOD } from "./method/v1.js";

/** Templates a run writes from, served from the package per method. */
const RUN_TEMPLATES = [
  "card",
  "no-go",
  "reaction",
  "case-draft",
  "cupola-issue-draft",
  "phase-outcome",
  "changes/catalog",
  "changes/fix",
  "changes/spec",
  "changes/release",
] as const;

function methodDir(method: number): string {
  return fileURLToPath(new URL(`../templates/method-${method}/`, import.meta.url));
}

/** Every template a method serves, by kind: `card`, `changes/catalog`, … */
export function templateKinds(method = METHOD): Map<string, string> {
  const dir = methodDir(method);
  const kinds = new Map<string, string>();
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const full = join(entry.parentPath, entry.name);
    const rel = full.slice(dir.length).replaceAll("\\", "/");
    kinds.set(rel.replace(/\.(md|json)$/, ""), full);
  }
  // The steering a project owns, for the dialogue that writes or grows it (cupola-steering).
  const steering = fileURLToPath(new URL("../templates/install/.kiro/steering/", import.meta.url));
  for (const name of ["operations", "principles", "e2e"]) {
    kinds.set(`steering/${name}`, join(steering, `${name}.md`));
  }
  return kinds;
}

export function templatePath(kind: string, method = METHOD): string {
  const kinds = templateKinds(method);
  const path = kinds.get(kind);
  if (!path) {
    const known = [...kinds.keys()].sort().join(", ");
    throw new Error(`no template ${kind} in method ${method}; known: ${known}`);
  }
  return path;
}

export function runTemplates(method = METHOD): Record<string, string> {
  return Object.fromEntries(RUN_TEMPLATES.map((t) => [t, templatePath(t, method)]));
}

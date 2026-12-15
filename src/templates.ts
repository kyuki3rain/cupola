import { readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../templates/", import.meta.url));

/**
 * The file of a template of the package (`case`, `epic`, `changes/doc`, …), read by the commands
 * that print it and by the ones that start a document from it.
 */
export function templateFile(name: string): string {
  return join(root, `${name}.md`);
}

/** Every template the package serves by kind: `case`, `report`, `changes/doc`, `steering/e2e`, … */
export function templateKinds(): Map<string, string> {
  const kinds = new Map<string, string>();
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !/\.(md|qnt)$/.test(entry.name)) continue;
    const full = join(entry.parentPath, entry.name);
    const rel = full.slice(root.length).replaceAll("\\", "/");
    // `install/` holds what `cupola update` writes into a project, not templates to print.
    if (rel.startsWith("install/")) continue;
    kinds.set(rel.replace(/\.(md|qnt)$/, ""), full);
  }
  // The steering a project owns, for the dialogue that writes or grows it (cupola-init).
  for (const name of ["operations", "principles", "e2e"]) {
    kinds.set(`steering/${name}`, join(root, "install", ".kiro", "steering", `${name}.md`));
  }
  return kinds;
}

export function templatePath(kind: string): string {
  const path = templateKinds().get(kind);
  if (!path) {
    const known = [...templateKinds().keys()].sort().join(", ");
    throw new Error(`no template ${kind}; known: ${known}`);
  }
  return path;
}

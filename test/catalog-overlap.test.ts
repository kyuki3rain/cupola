import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { entriesChanged } from "../src/core/catalog-overlap.js";

const DIR = ".cupola/behavior/api";
const AREA = `---
kind: behavior-area
method: 1
area: lists
component: api
summary: Lists
---

<!-- precise layer -->

### lists.add-appends
Adding an item appends it.
- origin: catalog c
- verified: test
- model: add

### lists.looks-tidy
The list looks tidy.
- origin: catalog c
- verified: manual: by eye
- model: none: appearance: how it is drawn
`;

function commit(dir: string, files: Record<string, string>): string {
  for (const [path, text] of Object.entries(files)) writeFileSync(join(dir, DIR, path), text);
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "c"], {
    cwd: dir,
  });
  return execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();
}

describe("entries changed between two commits", () => {
  it("counts a change to an area's model as a change of every entry that names it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cupola-overlap-"));
    execFileSync("git", ["init", "-q", dir]);
    mkdirSync(join(dir, DIR), { recursive: true });
    const model =
      "module lists {\n  pure def add(l: List[str], x: str): List[str] = l.append(x)\n}\n";
    const before = commit(dir, { "lists.md": AREA, "lists.qnt": model });
    const after = commit(dir, { "lists.qnt": model.replace("l.append(x)", "[x].concat(l)") });
    expect(await entriesChanged(dir, DIR, before, after)).toEqual([
      { id: "lists.add-appends", verified: "test", change: "changed" },
    ]);
  });
});

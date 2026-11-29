import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Every test's temporary directories go under one directory per run, removed
 * when the run ends, so that runs leave nothing behind in the system's tmp.
 */
export default function setup(): () => void {
  const root = mkdtempSync(join(tmpdir(), "cupola-test-"));
  process.env.TMPDIR = root;
  return () => rmSync(root, { recursive: true, force: true });
}

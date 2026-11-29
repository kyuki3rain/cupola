import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

/** The root of the git repository containing `cwd`. */
export async function repoRoot(cwd: string): Promise<string> {
  try {
    const { stdout } = await run("git", ["rev-parse", "--show-toplevel"], { cwd });
    return stdout.trim();
  } catch {
    throw new Error(`${cwd} is not inside a git repository`);
  }
}

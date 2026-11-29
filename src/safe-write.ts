import { lstatSync, realpathSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

/** A write that would leave the repository through a symbolic link, or a path outside it. */
export class OutsideRepositoryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OutsideRepositoryError";
  }
}

/**
 * Checks that writing `path` (absolute, or relative to `root`) stays inside
 * the repository at `root`: the target is not a symbolic link, and the real
 * path of its nearest existing directory is under the repository's real path,
 * so that no link committed to the repository leads the write elsewhere.
 * Returns the absolute path.
 */
export function assertInsideRepository(root: string, path: string): string {
  const target = resolve(root, path);
  let realRoot: string;
  try {
    realRoot = realpathSync(root);
  } catch (error) {
    throw new OutsideRepositoryError(
      `the repository at ${root} cannot be resolved (${(error as NodeJS.ErrnoException).code ?? "unknown"}); nothing was written`,
    );
  }
  // Paths are compared as strings: on a case-insensitive file system, or with
  // Windows short (8.3) names, a path inside may be spelled differently and be refused.
  if (!within(resolve(root), target)) {
    throw new OutsideRepositoryError(`${path} is outside the repository; nothing was written`);
  }
  let stat: ReturnType<typeof lstatSync> | undefined;
  try {
    stat = lstatSync(target);
  } catch {
    stat = undefined;
  }
  if (stat?.isSymbolicLink()) {
    throw new OutsideRepositoryError(
      `${relative(root, target)} is a symbolic link; Cupola does not write through links`,
    );
  }
  let dir = stat?.isDirectory() ? target : dirname(target);
  for (;;) {
    try {
      lstatSync(dir);
      break;
    } catch {
      const up = dirname(dir);
      if (up === dir) break;
      dir = up;
    }
  }
  let real: string;
  try {
    real = realpathSync(dir);
  } catch {
    real = "";
  }
  if (real === "" || !within(realRoot, real)) {
    throw new OutsideRepositoryError(
      `${relative(root, target)} leads outside the repository through a symbolic link; nothing was written`,
    );
  }
  return target;
}

/** Creates a directory inside the repository, with its parents, refusing to follow links out of it. */
export async function mkdirInside(root: string, path: string): Promise<void> {
  await mkdir(assertInsideRepository(root, path), { recursive: true });
}

/** Writes a file inside the repository, creating its directory, refusing to follow links out of it. */
export async function writeInside(root: string, path: string, text: string): Promise<void> {
  const target = assertInsideRepository(root, path);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, text);
}

function within(dir: string, path: string): boolean {
  const rel = relative(dir, path);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

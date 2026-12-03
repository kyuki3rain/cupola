import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { git } from "./git.js";

/** Read access to the files of a work item, in a checkout or at a git ref. */
export interface Tree {
  /** The file's content, or undefined when it does not exist. */
  read(path: string): Promise<string | undefined>;
  /** Names of the files directly in a directory; empty when it does not exist. */
  list(dir: string): Promise<string[]>;
  /** Names of the directories directly in a directory; empty when it does not exist. */
  dirs(dir: string): Promise<string[]>;
}

export function fsTree(root: string): Tree {
  return {
    async read(path) {
      const file = join(root, path);
      return existsSync(file) ? readFile(file, "utf8") : undefined;
    },
    async list(dir) {
      const path = join(root, dir);
      if (!existsSync(path)) return [];
      return (await readdir(path, { withFileTypes: true }))
        .filter((e) => e.isFile())
        .map((e) => e.name);
    },
    async dirs(dir) {
      const path = join(root, dir);
      if (!existsSync(path)) return [];
      return (await readdir(path, { withFileTypes: true }))
        .filter((e) => e.isDirectory())
        .map((e) => e.name);
    },
  };
}

/** Files at a commit, read with git without touching the working tree. */
export function gitTree(cwd: string, ref: string): Tree {
  return {
    async read(path) {
      try {
        return await git(cwd, ["show", `${ref}:${path}`]);
      } catch {
        return undefined;
      }
    },
    async list(dir) {
      try {
        const out = await git(cwd, ["ls-tree", "--name-only", `${ref}:${dir}`]);
        return out === "" ? [] : out.split("\n");
      } catch {
        return [];
      }
    },
    async dirs(dir) {
      try {
        const out = await git(cwd, ["ls-tree", "-d", "--name-only", `${ref}:${dir}`]);
        return out === "" ? [] : out.split("\n");
      } catch {
        return [];
      }
    },
  };
}

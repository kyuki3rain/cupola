import {
  CASES,
  casePath,
  enqueue,
  nextNumber,
  parseCase,
  QUEUE,
  renderCase,
} from "../core/case.ts";
import { run } from "../exec.ts";
import { commitOnto, fetch, mergeCommit, moveBranch, sharedTip, tip, userName } from "../git.ts";
import { t } from "../say.ts";
import type { Host } from "./host.ts";

/** Local mode: cases, the queue and reviews are files in git under .cupola/. */
export function localHost(root: string, base: string): Host {
  return {
    async addCase(text) {
      const by = await userName(root);
      const at = new Date().toISOString();
      let number = 0;
      await commitOnto(
        root,
        base,
        "cupola: case",
        async (read, list) => {
          number = nextNumber(await list(CASES));
          return [
            { path: casePath(number), content: renderCase(number, text, by, at) },
            { path: QUEUE, content: enqueue(await read(QUEUE), number) },
          ];
        },
        sharedTip,
      );
      return number;
    },
    async readCase(n) {
      await fetch(root);
      const at = await sharedTip(root, base);
      const r = await run("git", ["show", `${at}:${casePath(n)}`], { cwd: root });
      if (r.code !== 0) throw new Error(t(`There is no case ${n}`, `ケース ${n} がありません`));
      return parseCase(r.stdout).text;
    },
    incoming: async () => [],
    show: async () => undefined,
    find: async () => undefined,
    hold: async () => {},
    retire: async () => {},
    merged: async () => false,
    mayMerge: async () => {},
    async merge(branch, at, baseName, from) {
      await fetch(root);
      for (const [name, seen, now] of [
        [branch, at, await tip(root, branch)],
        [baseName, from, await sharedTip(root, baseName)],
      ])
        if (seen !== now)
          throw new Error(
            t(
              `${name} has moved. Run cupola merge again`,
              `${name} が動いたので、もう一度 cupola merge してください`,
            ),
          );
      const commit = await mergeCommit(root, from, at, `Merge ${branch}`);
      if (!commit) {
        throw new Error(
          t(
            `${branch} conflicts with ${baseName}. Merge ${baseName} into the epic's branch first`,
            `${branch} は ${baseName} とぶつかります。先に ${baseName} をエピックのブランチへマージしてください`,
          ),
        );
      }
      if (!(await moveBranch(root, baseName, from, commit))) {
        throw new Error(
          t(
            `${baseName} has moved. Run cupola merge again`,
            `${baseName} が動いたので、もう一度 cupola merge してください`,
          ),
        );
      }
    },
  };
}

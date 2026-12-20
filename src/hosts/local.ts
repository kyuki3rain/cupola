import {
  CASES,
  casePath,
  enqueue,
  nextNumber,
  parseCase,
  QUEUE,
  renderCase,
} from "../core/case.ts";
import { branchOf } from "../core/epic.ts";
import { run } from "../exec.ts";
import { commitOnto, fetch, mergeCommit, moveBranch, tip, userName } from "../git.ts";
import type { Host } from "./host.ts";

/** Local mode: cases, the queue and reviews are files in git under .cupola/. */
export function localHost(root: string, base: string): Host {
  return {
    async addCase(text) {
      const by = await userName(root);
      const at = new Date().toISOString();
      let number = 0;
      await commitOnto(root, base, "cupola: case", async (read, list) => {
        number = nextNumber(await list(CASES));
        return [
          { path: casePath(number), content: renderCase(number, text, by, at) },
          { path: QUEUE, content: enqueue(await read(QUEUE), number) },
        ];
      });
      return number;
    },
    async readCase(n) {
      await fetch(root);
      const at = await tip(root, base);
      const r = await run("git", ["show", `${at}:${casePath(n)}`], { cwd: root });
      if (r.code !== 0) throw new Error(`ケース ${n} がありません`);
      return parseCase(r.stdout).text;
    },
    incoming: async () => [],
    show: async () => undefined,
    merged: async () => false,
    async merge(epic, at, baseName) {
      await fetch(root);
      const from = await tip(root, baseName);
      if (!from) throw new Error(`ベースブランチ ${baseName} がありません`);
      const commit = await mergeCommit(root, from, at, `Merge ${branchOf(epic)}`);
      if (!commit) {
        throw new Error(
          `${branchOf(epic)} は ${baseName} とぶつかります。先にエピックのブランチへ ${baseName} を取り込んでください`,
        );
      }
      if (!(await moveBranch(root, baseName, from, commit))) {
        throw new Error(`${baseName} が動いたので、もう一度 cupola merge してください`);
      }
    },
  };
}

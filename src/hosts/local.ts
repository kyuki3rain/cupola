import { randomBytes } from "node:crypto";
import {
  CASES,
  casePath,
  enqueue,
  nextNumber,
  parseCase,
  QUEUE,
  renderCase,
} from "../core/case.ts";
import { branchOf, reviewsDir } from "../core/epic.ts";
import { parseReview, type Review, renderReview } from "../core/review.ts";
import { run } from "../exec.ts";
import { commitOnto, fetch, git, mergeCommit, moveBranch, tip, userName } from "../git.ts";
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
    async reviews(epic, at) {
      const dir = reviewsDir(epic);
      const r = await run("git", ["ls-tree", "--name-only", `${at}:${dir}`], { cwd: root });
      const files = r.code === 0 ? r.stdout.split("\n").filter((f) => f.endsWith(".yaml")) : [];
      return Promise.all(
        files.map(async (f) => parseReview(await git(root, ["show", `${at}:${dir}/${f}`]))),
      );
    },
    async addReview(epic, review: Review) {
      const name = `${review.at.replace(/[:.]/g, "-")}-${randomBytes(3).toString("hex")}.yaml`;
      await commitOnto(root, branchOf(epic), `cupola: review ${review.kind}`, async () => [
        { path: `${reviewsDir(epic)}/${name}`, content: renderReview(review) },
      ]);
    },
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

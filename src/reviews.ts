import { randomBytes } from "node:crypto";
import { type EpicRef, reviewsDir } from "./core/epic.ts";
import { parseReview, type Review, renderReview } from "./core/review.ts";
import { run } from "./exec.ts";
import { commitOnto, git } from "./git.ts";

/**
 * Reviews are people's input to an epic, recorded one file each on its branch whatever way they
 * came in: the CLI writes them there, and words given on the pull request are taken in. The core
 * reads only this record.
 */
export async function readReviews(root: string, epic: EpicRef, at: string): Promise<Review[]> {
  const dir = reviewsDir(epic);
  const r = await run("git", ["ls-tree", "--name-only", `${at}:${dir}`], { cwd: root });
  const files = r.code === 0 ? r.stdout.split("\n").filter((f) => f.endsWith(".yaml")) : [];
  return Promise.all(
    files.map(async (f) => parseReview(await git(root, ["show", `${at}:${dir}/${f}`]))),
  );
}

const fileOf = (r: Review) =>
  `${r.at.replace(/[:.]/g, "-")}-${r.ref ? r.ref.replace(/[^a-z0-9-]/gi, "") : randomBytes(3).toString("hex")}.yaml`;

/** Records reviews on the branch they are about, leaving out any taken in already. */
export async function recordReviews(
  root: string,
  epic: EpicRef,
  branch: string,
  reviews: Review[],
) {
  if (reviews.length === 0) return;
  const kinds = [...new Set(reviews.map((r) => r.kind))].join(", ");
  await commitOnto(root, branch, `cupola: review ${kinds}`, async (_read, list) => {
    const have = new Set(await list(reviewsDir(epic)));
    return reviews
      .map((r) => ({ path: `${reviewsDir(epic)}/${fileOf(r)}`, content: renderReview(r) }))
      .filter((f) => !have.has(f.path.slice(reviewsDir(epic).length + 1)));
  });
}

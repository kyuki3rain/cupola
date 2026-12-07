import { appendEvent, type Ctx } from "./ctx.js";
import type { Derived } from "./derive.js";
import { type About, aboutKey, type Gate } from "./events.js";
import { pushedBranch } from "./merges.js";

/** What a gate is called in ids: the work, and the spec for a spec's gate. */
function slug(about: About): string {
  return about.kind === "spec"
    ? `${about.work}-${about.spec}`
    : about.kind === "work"
      ? about.id
      : "project";
}

/** A change of a gate: a branch pushed to a repository, to be merged into its base. */
export interface GateTarget {
  /** The repository's slug, as the change records it. */
  repo: string;
  /** A checkout of the repository: where git is asked about the branch. */
  root: string;
  branch: string;
  /** What it is merged into; the default branch when absent (a spec of an epic with several specs: the epic's). */
  base?: string;
}

export interface OpenedGate {
  message: string;
  /** The first change; see `changes` for all of them. */
  change: string;
  branch: string;
  head: string;
  round: number;
  changes: { change: string; repo: string; branch: string; base: string; head: string }[];
}

const idPart = (repo: string) => repo.toLowerCase().replace(/[^a-z0-9]+/g, "-");

/**
 * Opens a gate: a blocking message of kind gate, and the changes that answer it (pushed
 * branches; the host reference of each is the branch itself), one per repository the gate
 * touches, all opened together so that the gate is not answered while only some exist. Each
 * branch must be pushed and have commits its base lacks; nothing is opened unless all are. A
 * gate that was answered No-Go is opened again the same way: a new round, with the earlier
 * round's changes closed so that only the new ones count.
 */
export async function openGate(
  ctx: Ctx,
  derived: Derived,
  p: { about: About; gate: Gate; what: string; targets: GateTarget[] },
): Promise<OpenedGate> {
  if (p.targets.length === 0) throw new Error(`${p.gate} has no change to open`);
  const pushed = [];
  for (const t of p.targets) {
    const found = await pushedBranch(t.root, t.branch, t.base);
    if (!found)
      throw new Error(`${t.branch} is not on origin (${t.repo}): push it before opening ${p.gate}`);
    if (!found.ahead)
      throw new Error(
        `${t.branch} has nothing ${found.base} lacks${p.targets.length > 1 ? ` (${t.repo})` : ""}: there is nothing for ${p.gate} to accept`,
      );
    pushed.push({ target: t, found });
  }
  const earlier = Object.values(derived.changes).filter(
    (c) => aboutKey(c.about) === aboutKey(p.about) && c.gate === p.gate,
  );
  for (const c of earlier.filter((c) => c.status === "open"))
    await appendEvent(ctx, "change.closed", p.about, { change: c.change });
  // The round after the latest one: the messages of earlier rounds are open, or gone.
  const prefix = `gate-${slug(p.about)}-${p.gate.toLowerCase()}-`;
  const rounds = [...derived.open.map((m) => m.id), ...derived.closedMessages]
    .filter((m) => m.startsWith(prefix) && /^\d+$/.test(m.slice(prefix.length)))
    .map((m) => Number(m.slice(prefix.length)));
  const round = Math.max(0, earlier.length > 0 ? 1 : 0, ...rounds) + 1;
  const id = `${slug(p.about)}-${p.gate.toLowerCase()}-${round}`;
  const merging = pushed
    .map(
      ({ target, found }) =>
        `${target.branch} into ${found.base}${pushed.length > 1 ? ` in ${target.repo}` : ""}`,
    )
    .join("; ");
  await appendEvent(ctx, "message.opened", p.about, {
    id: `gate-${id}`,
    messageKind: "gate",
    text: `${p.gate}: ${p.what}. Accept it by merging ${merging}${pushed.length > 1 ? " (all of them)" : ""}; or answer No-Go (reject) with the reason.`,
    blocking: true,
    options: [{ key: "reject", label: "No-Go" }],
    gate: p.gate,
  });
  const changes = [];
  for (const { target, found } of pushed) {
    const change = `change-${id}${pushed.length > 1 ? `-${idPart(target.repo)}` : ""}`;
    await appendEvent(ctx, "change.opened", p.about, {
      change,
      repo: target.repo,
      ref: target.branch,
      gate: p.gate,
      head: found.head,
      ...(target.base ? { base: target.base } : {}),
    });
    changes.push({
      change,
      repo: target.repo,
      branch: target.branch,
      base: found.base,
      head: found.head,
    });
  }
  const first = changes[0];
  if (!first) throw new Error("unreachable: a gate has a change");
  return {
    message: `gate-${id}`,
    change: first.change,
    branch: first.branch,
    head: first.head,
    round,
    changes,
  };
}

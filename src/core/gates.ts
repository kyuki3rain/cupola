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

export interface OpenedGate {
  message: string;
  change: string;
  branch: string;
  head: string;
  round: number;
}

/**
 * Opens a gate: a blocking message of kind gate, and the change that answers
 * it (a pushed branch; its host reference is the branch itself). The branch
 * must be pushed and have commits the default branch lacks. A gate that was
 * answered No-Go is opened again the same way: a new round, with the earlier
 * round's changes closed so that only the new ones count.
 */
export async function openGate(
  ctx: Ctx,
  derived: Derived,
  p: { about: About; gate: Gate; branch: string; what: string },
): Promise<OpenedGate> {
  const pushed = await pushedBranch(ctx.root, p.branch);
  if (!pushed) throw new Error(`${p.branch} is not on origin: push it before opening ${p.gate}`);
  if (!pushed.ahead)
    throw new Error(
      `${p.branch} has nothing the default branch lacks: there is nothing for ${p.gate} to accept`,
    );
  const earlier = Object.values(derived.changes).filter(
    (c) => aboutKey(c.about) === aboutKey(p.about) && c.gate === p.gate,
  );
  for (const c of earlier.filter((c) => c.status === "open"))
    await appendEvent(ctx, "change.closed", p.about, { change: c.change });
  const round = earlier.length + 1;
  const id = `${slug(p.about)}-${p.gate.toLowerCase()}-${round}`;
  await appendEvent(ctx, "message.opened", p.about, {
    id: `gate-${id}`,
    messageKind: "gate",
    text: `${p.gate}: ${p.what}. Accept it by merging ${p.branch} into ${pushed.base}; or answer No-Go (reject) with the reason.`,
    blocking: true,
    options: [{ key: "reject", label: "No-Go" }],
    gate: p.gate,
  });
  await appendEvent(ctx, "change.opened", p.about, {
    change: `change-${id}`,
    repo: "origin",
    ref: p.branch,
    gate: p.gate,
    head: pushed.head,
  });
  return {
    message: `gate-${id}`,
    change: `change-${id}`,
    branch: p.branch,
    head: pushed.head,
    round,
  };
}

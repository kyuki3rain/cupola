import type { Ctx } from "./ctx.js";
import { epicBranch, specBranch } from "./names.js";
import { planSpec } from "./plan.js";
import type { State } from "./state.js";
import { treeLeft } from "./trees.js";

/**
 * The one thing to do next for each work, in the form a person or a session
 * can act on: what to do, and the skill that follows or does it. Derived, never
 * stored (AGENTS.md: every status has exactly one thing to do next).
 */
export interface Step {
  work: string;
  spec?: string;
  /** Whose turn it is. */
  who: "person" | "ai" | "none";
  /** What to do, in words. */
  do: string;
  /** The skill invocation that does it (the AI's turn), or the one to give once a person has acted. */
  skill?: string;
}

export async function stepsOf(ctx: Ctx, st: State): Promise<Step[]> {
  const steps: Step[] = [];
  const run = (work: string) => `cupola-run ${work}`;
  for (const w of Object.values(st.derived.works)) {
    if (w.kind !== "epic") continue;
    const doc = st.docs.get(w.id);
    if (w.state === "before-g1") {
      const gate = st.derived.open.find(
        (m) =>
          m.messageKind === "gate" &&
          m.gate === "G1" &&
          m.about.kind === "work" &&
          m.about.id === w.id,
      );
      steps.push(
        gate
          ? {
              work: w.id,
              who: "person",
              do: `Review epic ${w.id} on branch ${epicBranch(w.id)} and merge it into the default branch to accept G1; to answer No-Go, choose \`reject\` on ${gate.id} with the reason. Then:`,
              skill: run(w.id),
            }
          : {
              work: w.id,
              who: "ai",
              do: `Rewrite epic ${w.id} for the No-Go and open G1 again`,
              skill: `cupola-epic ${w.id}`,
            },
      );
      continue;
    }
    if (w.state === "held" || w.state === "stopped") {
      steps.push({
        work: w.id,
        who: w.state === "held" ? "person" : "none",
        do:
          w.state === "held" ? "The epic is held: answer the hold question" : "The epic is stopped",
      });
      continue;
    }
    if (w.state === "done") {
      const left =
        (await treeLeft(ctx, epicBranch(w.id))) ||
        (
          await Promise.all(Object.keys(w.specs).map((s) => treeLeft(ctx, specBranch(w.id, s))))
        ).some(Boolean);
      steps.push(
        left
          ? {
              work: w.id,
              who: "ai",
              do: `Epic ${w.id} is released; tidy up its worktrees`,
              skill: run(w.id),
            }
          : { work: w.id, who: "none", do: `Epic ${w.id} is released` },
      );
      continue;
    }
    if (!doc) {
      steps.push({
        work: w.id,
        who: "none",
        do: `The document of epic ${w.id} was not found on origin`,
      });
      continue;
    }
    for (const s of doc.specs) {
      const plan = planSpec(st, w.id, s);
      switch (plan.kind) {
        case "phase":
        case "open-gate":
          steps.push({
            work: w.id,
            spec: s.id,
            who: "ai",
            do: plan.kind === "phase" ? `Run phase ${plan.phase} of ${s.id}` : `Open G2 of ${s.id}`,
            skill: run(w.id),
          });
          break;
        case "gate":
          steps.push({
            work: w.id,
            spec: s.id,
            who: "person",
            do: `Review branch ${specBranch(w.id, s.id)} and merge it into the default branch to accept G2${doc.specs.length === 1 ? ", which releases the epic" : ""}; to answer No-Go, choose \`reject\` on ${plan.gate.id} with the reason. Then:`,
            skill: run(w.id),
          });
          break;
        case "blocked":
          steps.push({
            work: w.id,
            spec: s.id,
            who: "person",
            do: `Fix what blocks ${s.id} (${plan.messages[0]?.text ?? ""}), then choose \`fixed\` on ${plan.messages[0]?.id ?? "its message"}. Then:`,
            skill: run(w.id),
          });
          break;
        case "unsupported":
          steps.push({ work: w.id, spec: s.id, who: "none", do: `Spec ${s.id}: ${plan.reason}` });
          break;
        default:
          break;
      }
    }
  }
  return steps;
}

import type { Ctx } from "./ctx.js";
import { envResource, requestsOf } from "./e2e-locks.js";
import { type EpicDoc, hasEpicBranch } from "./epic-doc.js";
import { type About, aboutKey } from "./events.js";
import { epicBranch, epicRunResource, runResource, specBranch } from "./names.js";
import { placeOf, placesOfEpic } from "./places.js";
import { planEpic, planSpec, specAbout } from "./plan.js";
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

/** Whether a worktree or local branch of the epic is left in any repository it worked in. */
async function treesLeft(
  ctx: Ctx,
  st: State,
  id: string,
  doc: EpicDoc | undefined,
): Promise<boolean> {
  const w = st.derived.works[id];
  if (!w) return false;
  const places = doc ? await placesOfEpic(ctx, doc.specs) : [await placeOf(ctx, w.component)];
  for (const p of places) if (await treeLeft(p.main, epicBranch(id))) return true;
  for (const s of Object.keys(w.specs)) {
    const spec = doc?.specs.find((x) => x.id === s);
    const main = spec ? (await placeOf(ctx, spec.component)).main : ctx.main;
    if (await treeLeft(main, specBranch(id, s))) return true;
  }
  return false;
}

/**
 * What a phase that named shared environments waits for, when it is queued or someone else
 * has one: who holds it and since when. Only the one next step is the AI's (the run waits);
 * a person frees a holder whose session is gone with `cupola core run release --resource`.
 */
function waitingFor(st: State, about: About, needs: string[] | undefined): string {
  const requests = requestsOf(st.derived, about);
  const named = [
    ...requests.map((r) => r.resource),
    ...(needs ?? []).filter((n) => !n.startsWith("pool:")).map((n) => envResource(n)),
  ];
  const busy = named.flatMap((resource) => {
    const l = st.derived.locks[resource];
    if (!l || aboutKey(l.holder.about) === aboutKey(about)) return [];
    const holder = l.holder.by.kind === "person" ? l.holder.by.id : l.holder.by.session;
    return [`${resource} is held by ${holder} (${aboutKey(l.holder.about)}) since ${l.holder.at}`];
  });
  return busy.length === 0
    ? ""
    : `; it waits for the environment: ${busy.join("; ")} (a person frees a holder whose session is gone: cupola core run release <work> --resource <resource> --reason <why>)`;
}

const params = (p: Record<string, string> | undefined) =>
  Object.entries(p ?? {})
    .map(([k, v]) => `${k}=${v}`)
    .join(", ");

export async function stepsOf(ctx: Ctx, st: State): Promise<Step[]> {
  const steps: Step[] = [];
  const run = (work: string) => `cupola-run ${work}`;
  for (const w of Object.values(st.derived.works)) {
    if (w.kind === "operation") {
      // Ready until its first step is recorded: a person starts it, with the released runbook as the agreement.
      const started = st.plain.some(
        (e) =>
          (e.kind === "step.recorded" || e.kind === "phase.started") &&
          e.about.kind === "work" &&
          e.about.id === w.id,
      );
      if (w.state === "running" && !started)
        steps.push({
          work: w.id,
          who: "person",
          do: `operation ready: ${w.runbook ?? "a runbook"}${w.params && Object.keys(w.params).length > 0 ? ` (${params(w.params)})` : ""}; start it when you want it run`,
          skill: `cupola-operate ${w.id}`,
        });
      continue;
    }
    if (w.kind !== "epic") continue;
    const doc = st.docs.get(w.id);
    const noGo = st.derived.unexplained.find(
      (u) =>
        (u.about.kind === "work" ? u.about.id : u.about.kind === "spec" ? u.about.work : "") ===
        w.id,
    );
    if (noGo) {
      steps.push({
        work: w.id,
        who: "ai",
        do: `${noGo.by} answered No-Go without a reason: ask what was wrong and where to restart`,
        skill: "cupola-talk",
      });
      continue;
    }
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
              do: w.rethinking
                ? `Rewrite epic ${w.id} for the rethink, deciding each spec (keep, redo, drop), and open G1 again`
                : `Open G1 of epic ${w.id} again (rewrite the epic first if a No-Go asks for it)`,
              skill: `cupola-epic ${w.id}`,
            },
      );
      continue;
    }
    if (w.state === "held") {
      const question = st.derived.open.find(
        (m) => m.messageKind === "hold-question" && m.about.kind === "work" && m.about.id === w.id,
      );
      steps.push(
        question
          ? {
              work: w.id,
              who: "person",
              do: `Epic ${w.id} is held. ${question.addressee ?? "Anyone trusted"} answers the hold question ${question.id}: go on, rethink, or stop (stopping takes a reason). Say it to cupola-talk, or choose it with \`cupola core choose\``,
              skill: "cupola-talk",
            }
          : {
              work: w.id,
              who: "ai",
              do: `Epic ${w.id} is held${w.heldBy ? ` by ${w.heldBy}` : ""}: ask the hold question`,
              skill: "cupola-talk",
            },
      );
      continue;
    }
    if (w.state === "stopped" || w.state === "done") {
      const stopped = w.state === "stopped";
      const left =
        (stopped && Object.keys(w.specs).some((s) => st.derived.locks[runResource(w.id, s)])) ||
        (stopped && st.derived.locks[epicRunResource(w.id)] !== undefined) ||
        (await treesLeft(ctx, st, w.id, doc));
      steps.push(
        left
          ? {
              work: w.id,
              who: "ai",
              do: `Epic ${w.id} is ${stopped ? "stopped" : "released"}; tidy up its worktrees`,
              skill: run(w.id),
            }
          : { work: w.id, who: "none", do: `Epic ${w.id} is ${stopped ? "stopped" : "released"}` },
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
            do:
              plan.kind === "phase"
                ? `Run phase ${plan.phase} of ${s.id}${waitingFor(st, specAbout(w.id, s.id), plan.needs)}`
                : `Open G2 of ${s.id}`,
            skill: run(w.id),
          });
          break;
        case "gate":
          steps.push({
            work: w.id,
            spec: s.id,
            who: "person",
            do: hasEpicBranch(doc)
              ? `Review branch ${specBranch(w.id, s.id)} and merge it into ${epicBranch(w.id)} to accept G2; to answer No-Go, choose \`reject\` on ${plan.gate.id} with the reason. Then:`
              : `Review branch ${specBranch(w.id, s.id)} and merge it into the default branch to accept G2, which releases the epic; to answer No-Go, choose \`reject\` on ${plan.gate.id} with the reason. Then:`,
            skill: run(w.id),
          });
          break;
        case "blocked": {
          const first = plan.messages[0];
          steps.push(
            first?.messageKind === "blocked" || first === undefined
              ? {
                  work: w.id,
                  spec: s.id,
                  who: "person",
                  do: `Fix what blocks ${s.id} (${first?.text ?? ""}), then choose \`fixed\` on ${first?.id ?? "its message"}. Then:`,
                  skill: run(w.id),
                }
              : {
                  work: w.id,
                  spec: s.id,
                  who: "person",
                  do: `${first.addressee ?? "Anyone trusted"} answers ${first.id} (${first.messageKind}): ${first.text} [${first.options.map((o) => o.key).join(", ")}]. Say it to cupola-talk, or choose it with \`cupola core choose\`. Then:`,
                  skill: run(w.id),
                },
          );
          break;
        }
        case "depends":
          steps.push({
            work: w.id,
            spec: s.id,
            who: "none",
            do: `Spec ${s.id} waits for ${plan.on.join(", ")} to pass G2`,
          });
          break;
        default:
          break;
      }
    }
    // Every spec through G2: the epic's own turn, G3 (the release).
    const epic = planEpic(st, w.id, doc);
    switch (epic.kind) {
      case "accept":
        steps.push({
          work: w.id,
          who: "ai",
          do: `Every spec of ${w.id} passed G2: run the accept phase (its goals checked on ${epicBranch(w.id)})${waitingFor(st, { kind: "work", id: w.id }, epic.needs)}`,
          skill: run(w.id),
        });
        break;
      case "open-g3":
        steps.push({
          work: w.id,
          who: "ai",
          do: `Every spec of ${w.id} passed G2: open G3 (the release)`,
          skill: run(w.id),
        });
        break;
      case "g3":
        steps.push({
          work: w.id,
          who: "person",
          do: `Review ${epicBranch(w.id)} (in each repository it has changes) and merge it into the default branch to release the epic; every change of ${epic.gate.id} must be merged; to answer No-Go, choose \`reject\` on ${epic.gate.id} with the reason. Then:`,
          skill: run(w.id),
        });
        break;
      case "g3-refused":
        steps.push({
          work: w.id,
          who: "ai",
          do: `G3 of ${w.id} was answered No-Go${epic.reason ? ` (${epic.reason})` : ""}: redo the spec(s) it names with \`cupola core run redo\``,
          skill: run(w.id),
        });
        break;
      case "blocked": {
        const first = epic.messages[0];
        steps.push({
          work: w.id,
          who: "person",
          do: `${first?.addressee ?? "Anyone trusted"} answers ${first?.id} (${first?.messageKind}): ${first?.text}. Then:`,
          skill: run(w.id),
        });
        break;
      }
      default:
        break;
    }
  }
  return steps;
}

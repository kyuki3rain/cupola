import { baseAhead } from "./branches.js";
import { catalogsLeft, waitingForCatalog } from "./catalog-locks.js";
import type { Ctx } from "./ctx.js";
import { envResource, requestsOf } from "./e2e-locks.js";
import { type EpicDoc, hasEpicBranch } from "./epic-doc.js";
import { type About, aboutKey } from "./events.js";
import { inSentence, refusalReasons } from "./gates.js";
import { catalogBranch, epicBranch, epicRunResource, runResource, specBranch } from "./names.js";
import { type OperationView, viewOf } from "./operation.js";
import { placeOf, placesOfEpic } from "./places.js";
import { planCatalog, planEpic, planSpec, specAbout } from "./plan.js";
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
    // A dropped spec is no longer in the document: it may have worked in any repository of the epic.
    const mains = spec
      ? [(await placeOf(ctx, spec.component)).main]
      : [ctx.main, ...places.map((p) => p.main)];
    for (const main of mains) if (await treeLeft(main, specBranch(id, s))) return true;
  }
  return false;
}

/**
 * What a phase that named shared environments waits for, when it is queued or someone else
 * has one: who holds it and since when. Only the one next step is the AI's (the run waits);
 * a person frees a holder whose session is gone with `cupola run release --resource`.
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
    : `; it waits for the environment: ${busy.join("; ")} (a person frees a holder whose session is gone: cupola run release <work> --resource <resource> --reason <why>)`;
}

/** Whether a catalog's worktree or local branch is left in its component's repository. */
async function catalogTreeLeft(ctx: Ctx, component: string, id: string): Promise<boolean> {
  return treeLeft((await placeOf(ctx, component)).main, catalogBranch(id));
}

/**
 * The one next step of an operation (docs/model.md, "operation"): a person starts it and carries
 * out each step, so its turn is the person's, except while it waits for the one before it.
 */
function operationStep(view: OperationView, st: State): Step | undefined {
  const w = st.derived.works[view.id];
  const base = { work: view.id };
  const detail = `${view.runbook || "a runbook"}${Object.keys(view.params).length > 0 ? ` (${params(view.params)})` : ""}`;
  switch (view.status) {
    case "waiting":
      return {
        ...base,
        who: "none",
        do: `Operation ${view.id} waits for ${view.waitingFor} to be done (${detail})`,
      };
    case "ready":
      return {
        ...base,
        who: "person",
        do: `operation ready: ${detail}; start it when you want it run`,
        skill: `cupola-operate ${view.id}`,
      };
    case "in-progress":
      return {
        ...base,
        who: "person",
        do: `Operation ${view.id} is under way (${view.recorded.length} step${view.recorded.length === 1 ? "" : "s"} recorded): carry on with the next step`,
        skill: `cupola-operate ${view.id}`,
      };
    case "blocked": {
      const first = view.blocking[0];
      return {
        ...base,
        who: "person",
        do: `Operation ${view.id} is blocked (${first?.text ?? ""}): fix what blocks it, then choose \`fixed\` on ${first?.id ?? "its message"}; or hold it and stop it (cupola-talk). Then:`,
        skill: `cupola-operate ${view.id}`,
      };
    }
    case "held": {
      const question = st.derived.open.find(
        (m) =>
          m.messageKind === "hold-question" && m.about.kind === "work" && m.about.id === view.id,
      );
      return question
        ? {
            ...base,
            who: "person",
            do: `Operation ${view.id} is held. ${question.addressee ?? "Anyone trusted"} answers the hold question ${question.id}: go on or stop (stopping takes a reason). Say it to cupola-talk`,
            skill: "cupola-talk",
          }
        : {
            ...base,
            who: "ai",
            do: `Operation ${view.id} is held${w?.heldBy ? ` by ${w.heldBy}` : ""}: ask the hold question`,
            skill: "cupola-talk",
          };
    }
    case "done":
    case "stopped":
      return undefined;
  }
}

const params = (p: Record<string, string> | undefined) =>
  Object.entries(p ?? {})
    .map(([k, v]) => `${k}=${v}`)
    .join(", ");

/** The one next step of a catalog (docs/model.md, "catalog"): its run, then its G2, a person's merge. */
async function catalogSteps(ctx: Ctx, st: State, id: string): Promise<Step[]> {
  const w = st.derived.works[id];
  if (!w) return [];
  const run = `cupola-run ${id}`;
  const base = { work: id };
  const noGo = st.derived.unexplained.find((u) => aboutKey(u.about) === `work:${id}`);
  if (noGo)
    return [
      {
        ...base,
        who: "ai",
        do: `${noGo.by} answered No-Go without a reason: ask what was wrong and where to restart`,
        skill: "cupola-talk",
      },
    ];
  if (w.state === "held") {
    const question = st.derived.open.find(
      (m) => m.messageKind === "hold-question" && m.about.kind === "work" && m.about.id === id,
    );
    return [
      question
        ? {
            ...base,
            who: "person",
            do: `Catalog ${id} is held. ${question.addressee ?? "Anyone trusted"} answers the hold question ${question.id}: go on or stop (stopping takes a reason). Say it to cupola-talk`,
            skill: "cupola-talk",
          }
        : {
            ...base,
            who: "ai",
            do: `Catalog ${id} is held${w.heldBy ? ` by ${w.heldBy}` : ""}: ask the hold question`,
            skill: "cupola-talk",
          },
    ];
  }
  if (w.state === "stopped" || w.state === "done") {
    const left =
      catalogsLeft(st.derived, id) ||
      st.derived.locks[epicRunResource(id)] !== undefined ||
      (await catalogTreeLeft(ctx, w.component, id));
    const what = w.state === "done" ? "recorded" : "stopped";
    // Once tidied up, the state line under the work list is all that is left.
    if (!left) return [];
    return [
      {
        ...base,
        who: "ai",
        do: `Catalog ${id} is ${what}; tidy up and free the catalog of ${w.component}`,
        skill: run,
      },
    ];
  }
  const plan = planCatalog(st, id);
  switch (plan.kind) {
    case "phase":
      return [
        {
          ...base,
          who: "ai",
          do: `Run phase ${plan.phase} of catalog ${id} (${w.component})${waitingForCatalog(st, { kind: "work", id }, w.component)}`,
          skill: run,
        },
      ];
    case "open-gate":
      return [{ ...base, who: "ai", do: `Open G2 of catalog ${id}`, skill: run }];
    case "gate":
      return [
        {
          ...base,
          who: "person",
          do: `Review branch ${catalogBranch(id)} and merge it into the default branch to accept G2, which records the catalog of ${w.component}; to answer No-Go, choose \`reject\` on ${plan.gate.id} with the reason. Then:`,
          skill: run,
        },
      ];
    case "blocked": {
      const first = plan.messages[0];
      return [
        {
          ...base,
          who: "person",
          do:
            first?.messageKind === "blocked" || first === undefined
              ? `Fix what blocks catalog ${id} (${first?.text ?? ""}), then choose \`fixed\` on ${first?.id ?? "its message"}. Then:`
              : `${first.addressee ?? "Anyone trusted"} answers ${first.id} (${first.messageKind}): ${first.text} [${first.options.map((o) => o.key).join(", ")}]. Say it to cupola-talk, or choose it with \`cupola choose\`. Then:`,
          skill: run,
        },
      ];
    }
    default:
      return [];
  }
}

export async function stepsOf(ctx: Ctx, st: State): Promise<Step[]> {
  const steps: Step[] = [];
  const run = (work: string) => `cupola-run ${work}`;
  for (const w of Object.values(st.derived.works)) {
    if (w.kind === "operation") {
      const step = operationStep(viewOf(st, w.id), st);
      if (step) steps.push(step);
      continue;
    }
    if (w.kind === "catalog") {
      steps.push(...(await catalogSteps(ctx, st, w.id)));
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
      const refused = refusalReasons(st.derived, { kind: "work", id: w.id }, "G1").at(-1);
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
                : refused
                  ? `Rewrite the plan to answer the refusal: ${inSentence(refused)} (epic ${w.id}; then open G1 again, with --note saying what changed)`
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
              do: `Epic ${w.id} is held. ${question.addressee ?? "Anyone trusted"} answers the hold question ${question.id}: go on, rethink, or stop (stopping takes a reason). Say it to cupola-talk, or choose it with \`cupola choose\``,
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
        catalogsLeft(st.derived, w.id) ||
        (await treesLeft(ctx, st, w.id, doc));
      // A finished work shows a step only while there is something to tidy up; afterwards its state line is all.
      if (left)
        steps.push({
          work: w.id,
          who: "ai",
          do: `Epic ${w.id} is ${stopped ? "stopped" : "released"}; tidy up its worktrees`,
          skill: run(w.id),
        });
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
        case "open-gate": {
          const refusedAt =
            plan.kind === "phase" && plan.redoReason !== undefined
              ? refusalReasons(st.derived, specAbout(w.id, s.id), "G2").at(-1)
              : undefined;
          steps.push({
            work: w.id,
            spec: s.id,
            who: "ai",
            do:
              plan.kind === "phase"
                ? `${refusedAt !== undefined && refusedAt.trim() === plan.redoReason?.trim() ? `Redo what was refused: ${inSentence(refusedAt)}; r` : "R"}un phase ${plan.phase} of ${s.id}${waitingFor(st, specAbout(w.id, s.id), plan.needs)}${s.changes_catalog ? waitingForCatalog(st, { kind: "work", id: w.id }, s.component) : ""}`
                : `Open G2 of ${s.id}`,
            skill: run(w.id),
          });
          break;
        }
        case "gate": {
          // Read from the branches as last fetched: no network call to show a status.
          const moved =
            hasEpicBranch(doc) &&
            (await baseAhead(
              (
                await placeOf(ctx, s.component)
              ).main,
              specBranch(w.id, s.id),
              epicBranch(w.id),
            ));
          steps.push({
            work: w.id,
            spec: s.id,
            who: "person",
            do: hasEpicBranch(doc)
              ? `Review branch ${specBranch(w.id, s.id)} and merge it into ${epicBranch(w.id)} to accept G2; to answer No-Go, choose \`reject\` on ${plan.gate.id} with the reason.${moved ? " The base moved: `cupola-run` will take it in." : ""} Then:`
              : `Review branch ${specBranch(w.id, s.id)} and merge it into the default branch to accept G2, which releases the epic; to answer No-Go, choose \`reject\` on ${plan.gate.id} with the reason. Then:`,
            skill: run(w.id),
          });
          break;
        }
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
                  do: `${first.addressee ?? "Anyone trusted"} answers ${first.id} (${first.messageKind}): ${first.text} [${first.options.map((o) => o.key).join(", ")}]. Say it to cupola-talk, or choose it with \`cupola choose\`. Then:`,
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
          do: `Nothing for you; the AI is checking the epic as a whole (the accept phase: every spec of ${w.id} passed G2, and its goals are checked on ${epicBranch(w.id)}) before G3 opens${waitingFor(st, { kind: "work", id: w.id }, epic.needs)}`,
          skill: run(w.id),
        });
        break;
      case "open-g3":
        steps.push({
          work: w.id,
          who: "ai",
          do: `Nothing for you yet; every spec of ${w.id} passed G2 and the epic as a whole checks out: next the AI will open G3 (the release)`,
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
          do: `Redo what was refused${epic.reason ? `: ${inSentence(epic.reason)}` : ""} (G3 of ${w.id} was answered No-Go): send the spec(s) it names back with \`cupola run redo\``,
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

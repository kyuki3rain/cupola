import { readFileSync } from "node:fs";
import { z } from "zod";
import { parseFrontMatter } from "../frontmatter.js";
import { templateFile } from "../templates.js";
import { appendEvent, type Ctx } from "./ctx.js";
import { parseEntries } from "./entries.js";
import { type Candidate, type Event, METHOD } from "./events.js";
import { loadState } from "./state.js";

/**
 * A catalog's creation and what it hands over (docs/model.md, "catalog"): the decisions made
 * before it starts, which its run reads and never asks about, and the case candidates it lists for a
 * person: behavior it recorded as the code does it, which may not be what was meant.
 */

function template(name: string): string {
  return readFileSync(templateFile(name), "utf8");
}
export const catalogTemplate = () => template("catalog");
export const decisionsTemplate = () => template("decisions");

/**
 * Every difference is recorded as the code does it: `candidate` also lists it as a case candidate,
 * because the other side (an agreed entry, the docs) may be what was meant.
 */
export const DECISIONS = ["catalog", "candidate"] as const;
export type Decision = (typeof DECISIONS)[number];

const DecisionsFront = z.strictObject({
  kind: z.literal("catalog-decisions"),
  method: z.number().int().positive(),
  component: z.string().min(1),
});

export interface Decisions {
  component: string;
  entries: {
    id: string;
    title: string;
    decision: Decision;
    fields: Record<string, string | undefined>;
  }[];
}

/** Reads a decisions file: its front matter and the `decision` of each ID-led entry; nothing else. */
export function parseDecisions(text: string, file = "the decisions"): Decisions {
  const { data, body } = parseFrontMatter(text, file);
  const front = DecisionsFront.safeParse(data);
  if (!front.success) throw new Error(`${file}: ${z.prettifyError(front.error)}`);
  if (front.data.method !== METHOD)
    throw new Error(`${file}: it is method ${front.data.method}, not ${METHOD}`);
  const entries = parseEntries(body, /^D\d+$/).map((e) => {
    const decision = e.fields.decision;
    if (!(DECISIONS as readonly (string | undefined)[]).includes(decision))
      throw new Error(
        `${file}: ${e.id} decides ${decision ?? "nothing"}; one of ${DECISIONS.join(", ")}`,
      );
    return { id: e.id, title: e.title, decision: decision as Decision, fields: e.fields };
  });
  return { component: front.data.component, entries };
}

/** The first free id for a component's catalog: `<component>-catalog`, then `-2`, `-3`, … */
export function catalogId(component: string, taken: (id: string) => boolean): string {
  const base = `${component}-catalog`;
  for (let n = 1; ; n++) {
    const id = n === 1 ? base : `${base}-${n}`;
    if (!taken(id)) return id;
  }
}

/**
 * `catalog new <component>`: the work is created and starts running (a catalog passes no G1); its
 * run takes the component's catalog when it begins. One catalog of a component at a time: a second
 * would only wait for the first, and records the same entries.
 */
export async function catalogNew(
  ctx: Ctx,
  component: string,
  opts: { decisions?: string | undefined; from: string; known?: string[] | undefined },
): Promise<{ work: string; component: string; decisions: number }> {
  if (opts.known && !opts.known.includes(component))
    throw new Error(`${component} is not a configured component (${opts.known.join(", ")})`);
  const decisions =
    opts.decisions === undefined ? undefined : parseDecisions(opts.decisions, "the decisions");
  if (decisions && decisions.component !== component)
    throw new Error(`the decisions are for ${decisions.component}, not ${component}`);
  const st = await loadState(ctx, { ingest: false });
  const open = Object.values(st.derived.works).find(
    (w) =>
      w.kind === "catalog" &&
      w.component === component &&
      w.state !== "done" &&
      w.state !== "stopped",
  );
  if (open)
    throw new Error(`the catalog of ${component} is under way already: ${open.id} (${open.state})`);
  const work = catalogId(component, (id) => st.derived.works[id] !== undefined);
  await appendEvent(
    ctx,
    "work.created",
    { kind: "work", id: work },
    {
      work,
      workKind: "catalog",
      component,
      from: opts.from,
      cases: [],
      ...(opts.decisions === undefined ? {} : { decisions: opts.decisions }),
    },
  );
  return { work, component, decisions: decisions?.entries.length ?? 0 };
}

/**
 * What the catalog's acceptance gate says a person judges: what it records, where its human layer
 * is (each area's first part), and the case candidates it filed in the backlog: behavior recorded as
 * the code does it that may not be what was meant, each for a person to make ready or withdraw.
 */
export function catalogSummary(
  folder: string,
  areas: { file: string; entries: number }[],
  candidates: { case: string; candidate: Candidate }[],
): string[] {
  const total = areas.reduce((n, a) => n + a.entries, 0);
  const lines = [
    `It records ${total} ${total === 1 ? "entry" : "entries"} in ${areas.length} ${areas.length === 1 ? "area" : "areas"}, each as the code does it today. To judge it, read the first part of each area (what users do there; the entries below it are for the AI and the tests): ${areas.map((a) => `${folder}/${a.file} (${a.entries})`).join(", ")}; the index is ${folder}/README.md.`,
  ];
  if (candidates.length > 0) {
    lines.push(
      "Case candidates: what the AI found that may not be what was meant. Each is recorded as the code does it, and filed as a case in the backlog, where nobody has decided anything yet. For each case, if it is as intended, withdraw it; if it should change, mark it ready (the `ready` label). Accepting this catalog decides none of them.",
    );
    for (const { case: id, candidate: c } of candidates)
      lines.push(
        `- ${id}: ${c.title}${c.kind === "structure" ? " (how the code is built; users see nothing of it)" : ""}. Today: ${c.observed} Why it may not be what was meant: ${c.why}`,
      );
  }
  return lines;
}

/**
 * The case candidates of a catalog: those its decisions marked, then those its phases reported, a
 * later report of an id replacing an earlier one.
 */
export function candidatesOf(plain: Event[], work: string): Candidate[] {
  const found = new Map<string, Candidate>();
  for (const e of plain) {
    if (e.kind === "work.created" && e.work === work && e.decisions) {
      for (const d of parseDecisions(e.decisions).entries)
        if (d.decision === "candidate")
          found.set(d.id, {
            // A case id is kebab-case: D1 is d1.
            id: d.id.toLowerCase(),
            title: d.title,
            observed: d.fields["code-does"] ?? "",
            why: d.fields.why ?? "",
            expected: d.fields["catalog-says"] ?? "",
            ...(d.fields.where ? { entries: [d.fields.where] } : {}),
          });
    } else if (
      e.kind === "phase.finished" &&
      e.about.kind === "work" &&
      e.about.id === work &&
      e.candidates
    )
      for (const c of e.candidates) found.set(c.id, c);
  }
  return [...found.values()];
}

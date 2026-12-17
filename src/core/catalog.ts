import { readFileSync } from "node:fs";
import { z } from "zod";
import { parseFrontMatter } from "../frontmatter.js";
import { templateFile } from "../templates.js";
import { appendEvent, type Ctx } from "./ctx.js";
import { parseEntries } from "./entries.js";
import { epicNew } from "./epic.js";
import { type Event, METHOD } from "./events.js";
import { loadState } from "./state.js";

/**
 * A catalog's creation and what it hands over (docs/model.md, "catalog"): the decisions made
 * before it starts, which its run reads and never asks about, and the epic a run opens for behavior
 * it met that was not decided and looks wrong.
 */

function template(name: string): string {
  return readFileSync(templateFile(name), "utf8");
}
export const catalogTemplate = () => template("catalog");
export const decisionsTemplate = () => template("decisions");

export const DECISIONS = ["catalog", "epic", "nothing"] as const;
export type Decision = (typeof DECISIONS)[number];

const DecisionsFront = z.strictObject({
  kind: z.literal("catalog-decisions"),
  method: z.number().int().positive(),
  component: z.string().min(1),
});

export interface Decisions {
  component: string;
  entries: { id: string; title: string; decision: Decision }[];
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
    return { id: e.id, title: e.title, decision: decision as Decision };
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
 * What a catalog run found that looks wrong and left out of the catalog: behavior a user meets, or
 * (`structure`) code too tangled to check from outside, which no user sees.
 */
export interface Finding {
  id: string;
  kind?: "behavior" | "structure" | undefined;
  title: string;
  observed: string;
  expected: string;
  verify: string;
}

/**
 * The minimal epic a finding becomes: one spec on the catalog's component, one goal (what the
 * behavior should be, with how to see it), and the finding as the point to judge at G1. It is a
 * draft for a person: at G1 they accept it, or answer No-Go and have it rewritten.
 */
export function findingEpic(
  work: string,
  component: string,
  f: Finding,
): { id: string; text: string } {
  const id = `${work}-${f.id}`;
  const line = (s: string) => s.replace(/\s+/g, " ").trim();
  const structure = f.kind === "structure";
  const intro = structure
    ? `While recording how ${component} behaves, the catalog ${work} found code that is hard to check from outside. Users of ${component} see no change from this epic; the catalog's tests keep checking what they see while it changes.`
    : `While recording how ${component} behaves, the catalog ${work} met behavior that looks wrong. The catalog leaves it out: it neither records it nor pins it with a test. This epic is for you to decide what it should be.`;
  const point = structure
    ? "Whether to change the code's structure at all — adopted: yes, so that its behavior can be checked directly"
    : "Whether this is wrong at all — adopted: yes, and the proposal above is what it should be";
  // Named by what it would deliver, which is what its gates and release show; the problem is U1.
  const title = line(f.expected);
  const goal = structure ? `No change for users: ${line(f.expected)}` : line(f.expected);
  const text = `---
kind: epic
method: ${METHOD}
id: ${id}
title: ${JSON.stringify(title)}
specs:
  - id: check
    component: ${component}
    goal: ${JSON.stringify(goal)}
    mode: light
    delivery: deploy
---

# ${title}

${intro}

## Use cases

### U1 ${line(f.title)}

Today: ${line(f.observed)}

Proposed: ${line(f.expected)}

## To judge at G1

- ${point}

If it should stay as it is, say so in a comment: the AI asks you to confirm, then the work stops. To have the proposal changed instead, comment \`/cupola reject <what to change>\`.

<!-- precise layer -->

## Goals

### E1 ${line(f.expected)}
- covers: U1
- verify: ${line(f.verify)}
`;
  return { id, text };
}

/**
 * What the catalog's acceptance gate says a person judges: what it records, where its human layer
 * is (each area's first part), and the epics it opened for what it left out, which wait at their own
 * start gates and do not hold this one.
 */
export function catalogSummary(
  folder: string,
  areas: { file: string; entries: number }[],
  opened: string[],
): string[] {
  const total = areas.reduce((n, a) => n + a.entries, 0);
  const lines = [
    `It records ${total} ${total === 1 ? "entry" : "entries"} in ${areas.length} ${areas.length === 1 ? "area" : "areas"}. To judge it, read the first part of each area (what users do there; the entries below it are for the AI and the tests): ${areas.map((a) => `${folder}/${a.file} (${a.entries})`).join(", ")}; the index is ${folder}/README.md.`,
  ];
  if (opened.length > 0)
    lines.push(
      `Left out because it looks wrong, each an epic waiting at its own start gate, in any order (this catalog does not wait for them): ${opened.join(", ")}.`,
    );
  return lines;
}

/** The epics a catalog opened for its findings, from their creation in the log. */
export function openedFindings(plain: Event[], work: string): string[] {
  const from = `catalog ${work}: `;
  return plain.flatMap((e) =>
    e.kind === "work.created" && e.from.startsWith(from) ? [e.work] : [],
  );
}

/**
 * Opens an epic for each finding (it stops at G1) and links it to the cases the catalog serves.
 * A finding already opened (the phase was recorded again after a failure) is not opened twice.
 */
export async function openFindings(
  ctx: Ctx,
  work: string,
  component: string,
  cases: string[],
  findings: Finding[],
): Promise<string[]> {
  const opened: string[] = [];
  for (const f of findings) {
    const { id, text } = findingEpic(work, component, f);
    const st = await loadState(ctx, { ingest: false });
    if (!st.derived.works[id])
      await epicNew(
        ctx,
        id,
        text,
        `catalog ${work}: behavior left out of the catalog of ${component}`,
      );
    for (const c of cases)
      if (!st.derived.cases[c]?.works.includes(id))
        await appendEvent(ctx, "case.linked", { kind: "case", id: c }, { work: id });
    opened.push(id);
  }
  return opened;
}

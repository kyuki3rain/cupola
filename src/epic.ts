import { z } from "zod";
import type { Problem } from "./check.js";
import { parseFrontMatter } from "./frontmatter.js";

/**
 * The epic: front matter, and ID-led entries read with the
 * catalog's grammar. Headings are never parsed beyond their first token, and
 * the composition is read from its line facts, not from its section.
 */

export const PRECISE = "<!-- precise layer -->";

const KEBAB = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
/** Entry IDs of an epic, longest prefix first so that EA1 is not read as E…. */
const EPIC_ID = /^(EA|U|X|E|C|R)(\d+)$/;

export const EpicFront = z
  .strictObject({
    kind: z.literal("epic"),
    method: z.number().int(),
    id: z.string().regex(KEBAB, "a kebab-case name"),
    title: z.string().min(1),
    cases: z.array(z.string().regex(KEBAB, "case ids are kebab-case")).min(1),
    compatibility: z.enum(["required", "not-required"]),
    specs: z
      .array(
        z.strictObject({
          component: z.string().min(1),
          after: z.array(z.string()).optional(),
        }),
      )
      .default([]),
    /**
     * Runbooks carried out after the specs are released (or, with no specs, once
     * agreed), in this order: one execution each, given these params.
     */
    procedures: z
      .array(
        z.strictObject({
          runbook: z.string().regex(KEBAB, "runbook ids are kebab-case"),
          params: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
        }),
      )
      .default([]),
  })
  .refine((f) => f.specs.length + f.procedures.length > 0, {
    message: "an epic needs specs, procedures, or both",
  });
export type EpicFront = z.infer<typeof EpicFront>;

export interface EpicEntry {
  id: string;
  /** The entry kind: U, X, E, EA, C, or R. */
  type: string;
  /** The heading after the ID; for a contract, its component then its name. */
  title: string;
  line: number;
  /** `- key: value` bullets, in order (a key may repeat). */
  fields: { key: string; value: string; line: number }[];
}

export interface Composition {
  /** `E1` or `C1.a1`. */
  left: string;
  right: string[];
  line: number;
}

export interface Message {
  /** The participant's name (after `as`), and its id in the diagram. */
  from: string;
  to: string;
  fromId: string;
  toId: string;
  label: string;
  line: number;
}

export interface Epic {
  front: unknown;
  entries: EpicEntry[];
  composition: Composition[];
  /** Messages of the sequence diagrams, with participants resolved to their names. */
  messages: Message[];
  precise: boolean;
  /** Lines that still hold a template placeholder. */
  placeholders: number[];
}

const FIELD = /^-\s+([a-z][a-z0-9-]*):\s*(.*)$/;
const COMPOSITION = /^-\s+(E\d+|C\d+\.a\d+)\s*<=\s*(.+)$/;
const PARTICIPANT = /^\s*(participant|actor)\s+(\S+)(?:\s+as\s+(.+?))?\s*$/;
const ARROW = /^\s*([^\s:+-][^:]*?)\s*(-{1,2}(?:>>|>|x|\)))[+-]?\s*([^:]+?)\s*:\s*(.*)$/;

/** A line without its HTML comments, and whether a comment is still open at its end. */
export function stripComments(line: string, open: boolean): [string, boolean] {
  let out = "";
  let rest = line;
  let comment = open;
  while (rest !== "") {
    if (comment) {
      const end = rest.indexOf("-->");
      if (end < 0) return [out, true];
      rest = rest.slice(end + 3);
      comment = false;
    } else {
      const start = rest.indexOf("<!--");
      if (start < 0) return [out + rest, false];
      out += rest.slice(0, start);
      rest = rest.slice(start + 4);
      comment = true;
    }
  }
  return [out, comment];
}

export function parseEpic(raw: string): Epic {
  const text = raw.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const { data, body } = parseFrontMatter(text);
  const offset = text.slice(0, text.length - body.length).split("\n").length - 1;
  const lines = body.split("\n");
  const entries: EpicEntry[] = [];
  const composition: Composition[] = [];
  const messages: Message[] = [];
  const placeholders: number[] = [];
  let current: EpicEntry | undefined;
  let fence: string | undefined;
  let mermaid: Map<string, string> | undefined;
  let precise = false;
  let comment = false;
  lines.forEach((original, i) => {
    let line = original;
    const n = offset + i + 1;
    if (!comment && !fence && line.trim() === PRECISE) {
      precise = true;
      return;
    }
    // Guidance comments are not part of the document, wherever they start and end.
    if (!fence) {
      const had = comment || line.includes("<!--");
      [line, comment] = stripComments(line, comment);
      if (had && line.trim() === "") return;
    }
    if (line.includes("{{")) placeholders.push(n);
    const fenceMark = /^(```+|~~~+)\s*(\S*)/.exec(line.trim());
    if (fence !== undefined || fenceMark) {
      if (fence === undefined) {
        fence = fenceMark?.[1];
        mermaid = fenceMark?.[2] === "mermaid" ? new Map() : undefined;
      } else if (fenceMark?.[1]?.startsWith(fence) && !fenceMark[2]) {
        fence = undefined;
        mermaid = undefined;
      } else if (mermaid) {
        const p = PARTICIPANT.exec(line);
        if (p) mermaid.set(p[2] ?? "", (p[3] ?? p[2] ?? "").trim());
        const m = ARROW.exec(line);
        if (m) {
          const from = (m[1] ?? "").trim();
          const to = (m[3] ?? "").trim();
          messages.push({
            from: mermaid.get(from) ?? from,
            to: mermaid.get(to) ?? to,
            fromId: from,
            toId: to,
            label: (m[4] ?? "").trim(),
            line: n,
          });
        }
      }
      return;
    }
    const heading = /^#{1,6}\s+(\S+)\s*(.*)$/.exec(line);
    if (heading) {
      const id = heading[1] ?? "";
      const kind = EPIC_ID.exec(id);
      current = kind
        ? { id, type: kind[1] ?? "", title: (heading[2] ?? "").trim(), line: n, fields: [] }
        : undefined;
      if (current) entries.push(current);
      return;
    }
    const comp = COMPOSITION.exec(line);
    if (comp && !current) {
      composition.push({
        left: comp[1] ?? "",
        right: (comp[2] ?? "")
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
        line: n,
      });
      return;
    }
    const field = FIELD.exec(line);
    if (field && current)
      current.fields.push({ key: field[1] ?? "", value: (field[2] ?? "").trim(), line: n });
  });
  return { front: data, entries, composition, messages, precise, placeholders };
}

const field = (e: EpicEntry, key: string) => e.fields.find((f) => f.key === key)?.value;
const list = (value: string | undefined) =>
  (value ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

const X_VERIFY = /^(acceptance [a-z0-9-]+|acceptance-check)$/;
const E_VERIFY =
  /^(acceptance [a-z0-9-]+|acceptance-check|spec-tests|e2e|procedure [a-z0-9-]+|none: .+)$/;
const CATALOG_ID = /^[a-z0-9-]+\.[a-z0-9-]+$/;

/**
 * What `cupola check` lints in an epic: the deterministic part.
 * The composition checker agent judges whether the contracts really imply the
 * requirements. Whether every case criterion is covered needs the cases, which
 * the skill reads from the tracker.
 */
export function checkEpic(
  file: string,
  raw: string,
  components: string[],
  /** The runbooks in the hub, when known, each with the params it declares. */
  runbooks?: Map<string, string[]>,
): Problem[] {
  const problems: Problem[] = [];
  const p = (message: string, line?: number) =>
    problems.push({ file, ...(line ? { line } : {}), message });
  let epic: Epic;
  try {
    epic = parseEpic(raw);
  } catch (error) {
    p((error as Error).message);
    return problems;
  }
  const front = EpicFront.safeParse(epic.front);
  if (!front.success) {
    for (const issue of front.error.issues)
      p(`front matter ${issue.path.join(".") || "(root)"}: ${issue.message}`);
  }
  const fm = front.success ? front.data : undefined;
  // The epic's folder is named by its id: `<id>/epic.md`.
  const name = file.split("/").at(-2);
  if (fm && fm.id !== name) p(`id is ${fm.id}, but the epic's folder is ${name}`);
  const specComponents = fm?.specs.map((s) => s.component) ?? [];
  const procedures = fm?.procedures.map((r) => r.runbook) ?? [];
  procedures.forEach((r, i) => {
    if (procedures.indexOf(r) !== i) p(`procedures: ${r} is listed twice`);
    if (runbooks && !runbooks.has(r)) p(`procedures: no runbook ${r}`);
  });
  for (const r of fm?.procedures ?? []) {
    const declared = runbooks?.get(r.runbook);
    if (!declared) continue;
    const given = Object.keys(r.params ?? {});
    const missing = declared.filter((k) => !given.includes(k));
    const unknown = given.filter((k) => !declared.includes(k));
    if (missing.length > 0) p(`procedures: ${r.runbook} needs params ${missing.join(", ")}`);
    if (unknown.length > 0) p(`procedures: ${r.runbook} has no params ${unknown.join(", ")}`);
  }
  for (const s of fm?.specs ?? []) {
    if (!components.includes(s.component)) p(`specs: ${s.component} is not a configured component`);
    for (const a of s.after ?? [])
      if (!specComponents.includes(a)) p(`specs: ${s.component} waits for ${a}, which has no spec`);
  }
  // Designs that wait for each other would never start.
  // A follow-up spec repeats its component: the waits of all its specs count.
  const after = new Map<string, string[]>();
  for (const s of fm?.specs ?? []) {
    after.set(s.component, [...(after.get(s.component) ?? []), ...(s.after ?? [])]);
  }
  const waits = (from: string, seen: Set<string>): boolean =>
    (after.get(from) ?? []).some((a) => seen.has(a) || waits(a, new Set([...seen, a])));
  for (const c of new Set(specComponents))
    if (waits(c, new Set([c]))) p(`specs: ${c} waits for itself through \`after\``);
  const multi = new Set(specComponents).size > 1;
  const verifiedIn = (id: string, v: string, line: number) => {
    if (v.startsWith("acceptance ") && !specComponents.includes(v.slice(11)))
      p(`${id}: ${v.slice(11)} has no spec in this epic`, line);
    if (v.startsWith("procedure ") && !procedures.includes(v.slice(10)))
      p(`${id}: ${v.slice(10)} is not one of the epic's procedures`, line);
    if (v === "acceptance-check" && !multi)
      p(
        `${id}: a one-component epic has no acceptance check; verify by \`acceptance <component>\``,
        line,
      );
  };
  if (!epic.precise) p("no `<!-- precise layer -->` marker");
  for (const line of epic.placeholders) p("template placeholder left ({{…}})", line);

  const byId = new Map<string, EpicEntry>();
  for (const e of epic.entries) {
    if (byId.has(e.id)) p(`${e.id} is used twice; IDs are never reused`, e.line);
    byId.set(e.id, e);
  }
  const live = epic.entries.filter((e) => field(e, "removed") === undefined);
  const of = (type: string) => live.filter((e) => e.type === type);
  const cases = new Set(fm?.cases ?? []);

  for (const x of of("X")) {
    const v = field(x, "verify");
    if (!v) p(`${x.id} has no verify`, x.line);
    else if (!X_VERIFY.test(v))
      p(`${x.id}: verify must be \`acceptance <component>\` or \`acceptance-check\``, x.line);
    else verifiedIn(x.id, v, x.line);
    for (const k of ["given", "when", "then"]) if (!field(x, k)) p(`${x.id} has no ${k}`, x.line);
  }
  for (const e of of("E")) {
    const v = field(e, "verify");
    if (!v) p(`${e.id} has no verify`, e.line);
    else if (!E_VERIFY.test(v))
      p(
        `${e.id}: verify must be acceptance <component>, acceptance-check, spec-tests, e2e, procedure <runbook>, or none: <what instead>`,
        e.line,
      );
    else verifiedIn(e.id, v, e.line);
    const examples = list(field(e, "examples"));
    if (v && (v === "acceptance-check" || v.startsWith("acceptance ")) && examples.length === 0)
      p(`${e.id} is verified by acceptance, which needs the examples it lists`, e.line);
    const covers = list(field(e, "covers"));
    if (covers.length === 0 && !field(e, "keeps"))
      p(`${e.id} has neither covers nor keeps`, e.line);
    for (const c of covers) {
      const m = /^([a-z0-9-]+)#S\d+$/.exec(c);
      if (!m) p(`${e.id}: covers ${c} is not <case>#S<n>`, e.line);
      else if (!cases.has(m[1] ?? ""))
        p(`${e.id}: covers ${c}, but ${m[1]} is not in cases`, e.line);
    }
    for (const x of examples) {
      const ex = byId.get(x);
      if (ex?.type !== "X") p(`${e.id}: example ${x} does not exist`, e.line);
      else if (field(ex, "removed") !== undefined) p(`${e.id}: example ${x} was removed`, e.line);
    }
    const keeps = field(e, "keeps");
    for (const k of list(keeps))
      if (!CATALOG_ID.test(k)) p(`${e.id}: keeps ${k} is not a catalog ID`, e.line);
  }

  // Only procedures: nothing is built, so nothing is verified by tests.
  if (fm && specComponents.length === 0) {
    for (const x of of("X"))
      p(`${x.id}: an epic without specs has no examples; they are verified by a spec`, x.line);
    for (const e of of("E")) {
      const v = field(e, "verify") ?? "";
      if (v && !v.startsWith("procedure ") && !v.startsWith("none: "))
        p(
          `${e.id}: an epic without specs verifies by \`procedure <runbook>\` or \`none: …\``,
          e.line,
        );
    }
  }
  const contracts = of("C");
  if (!multi && contracts.length > 0)
    p("a one-component epic has no contracts: its requirements are its contract");
  if (multi && contracts.length === 0) p("an epic across components needs contracts (C#)");
  /** Each contract line's ID, with where it is written. */
  const lineAt = new Map<string, number>();
  const lines = { has: (id: string) => lineAt.has(id) };
  for (const c of contracts) {
    const component = c.title.split(/\s+/)[0] ?? "";
    if (!specComponents.includes(component))
      p(`${c.id}: ${component || "(no component)"} has no spec in this epic`, c.line);
    if (!/^\d+$/.test(field(c, "rev") ?? "")) p(`${c.id} has no rev (a number)`, c.line);
    for (const f of c.fields) {
      if (/^[ag]\d+$/.test(f.key)) {
        const id = `${c.id}.${f.key}`;
        if (lines.has(id)) p(`${id} is used twice`, f.line);
        lineAt.set(id, f.line);
      } else if (!["rev", "removed"].includes(f.key)) p(`${c.id}: unknown key ${f.key}`, f.line);
    }
  }
  const eas = new Set(of("EA").map((e) => e.id));
  if (multi) {
    const left = new Map<string, number>();
    for (const c of epic.composition) left.set(c.left, (left.get(c.left) ?? 0) + 1);
    for (const e of of("E")) {
      const n = left.get(e.id) ?? 0;
      if (n !== 1)
        p(`${e.id} is on the left of ${n} composition lines; it must be on exactly one`, e.line);
    }
    for (const [id, at] of lineAt) {
      if (!/\.a\d+$/.test(id)) continue;
      const n = left.get(id) ?? 0;
      if (n !== 1)
        p(`${id} is on the left of ${n} composition lines; it must be on exactly one`, at);
    }
    for (const c of epic.composition) {
      for (const r of c.right) {
        const known = c.left.startsWith("E")
          ? lines.has(r) && /\.g\d+$/.test(r)
          : (lines.has(r) && /\.g\d+$/.test(r)) || eas.has(r) || CATALOG_ID.test(r);
        if (!known)
          p(
            `composition ${c.left}: ${r} is not a declared guarantee${c.left.startsWith("E") ? "" : ", EA#, or catalog ID"}`,
            c.line,
          );
      }
      if (!byId.has(c.left.split(".")[0] ?? "") || (c.left.includes(".") && !lines.has(c.left)))
        p(`composition: ${c.left} is not declared`, c.line);
    }
    const declared = new Set(contracts.map((c) => c.id));
    for (const m of epic.messages) {
      const side = (name: string, id: string) =>
        specComponents.includes(name) ? name : specComponents.includes(id) ? id : undefined;
      const from = side(m.from, m.fromId);
      const to = side(m.to, m.toId);
      if (!from || !to || from === to) continue;
      const cited = /^(C\d+)\b/.exec(m.label)?.[1];
      if (!cited)
        p(`message ${from} → ${to} cites no contract ("${m.label.slice(0, 40)}")`, m.line);
      else if (!declared.has(cited))
        p(`message ${from} → ${to} cites ${cited}, which is not declared`, m.line);
    }
  } else if (epic.composition.length > 0) {
    p("a one-component epic has no composition", epic.composition[0]?.line);
  }
  return problems;
}

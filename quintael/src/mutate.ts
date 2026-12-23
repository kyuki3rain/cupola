import type { Model } from "./config.ts";
import { expressions, type Node, type Parsed, parse, reachable } from "./quint.ts";

/** The model with one thing wrong in it. */
export interface Broken {
  text: string;
  /** For people: where, and what became what. */
  where: string;
}

export const BROKEN = "broken";
const own = (name: string) => `${BROKEN}_${name}`;

/**
 * The model under another name, with its variables renamed: Quint tells the variables of two
 * modules apart by name only.
 */
async function twin(model: Model): Promise<Parsed> {
  const parsed = await parse(model.text, model.name, model.imports);
  const vars = new Set(parsed.declarations.filter((d) => d.kind === "var").map((d) => d.name));
  const at = new Set<number>();
  for (const d of parsed.declarations) {
    if (d.kind === "var") at.add(parsed.text.indexOf(d.name ?? "", parsed.range(d)[0] + 3));
    // The name on the left of an assignment is placed at the whole of it, so at its start too.
    for (const e of expressions(d.expr))
      if (e.kind === "name" && vars.has(e.name)) at.add(parsed.range(e)[0]);
  }
  let text = parsed.text;
  for (const i of [...at].sort((a, b) => b - a))
    text = `${text.slice(0, i)}${BROKEN}_${text.slice(i)}`;
  text = text.replace(new RegExp(`\\bmodule\\s+${model.name}\\b`), `module ${BROKEN}`);
  return parse(text, BROKEN, model.imports);
}

const SWAPS: Record<string, string[]> = {
  eq: ["!="],
  neq: ["=="],
  igt: [">=", "<"],
  igte: [">", "<"],
  ilt: ["<=", ">"],
  ilte: ["<", ">"],
  iadd: ["-"],
  isub: ["+"],
  implies: ["and"],
};

/** Every way the model is broken, in the order of its text. */
export async function breakings(model: Model): Promise<Broken[]> {
  const p = await twin(model);
  const slice = (n: Node) => p.text.slice(...p.range(n));
  const kin = new Map<string, string[]>();
  for (const d of p.declarations) {
    if (d.kind !== "typedef" || d.type?.kind !== "sum") continue;
    const units = (d.type.fields?.fields ?? [])
      .filter((f) => f.fieldType.kind === "tup" && f.fieldType.fields?.fields?.length === 0)
      .map((f) => f.fieldName);
    for (const u of units) kin.set(u, units);
  }

  function* wrongs(e: Node): Generator<string> {
    const [a, b] = e.args ?? [];
    if (e.kind === "name") {
      const all = kin.get(e.name ?? "") ?? [];
      const i = all.indexOf(e.name ?? "");
      // Its neighbours: enough to be wrong, without trying every pair.
      for (const by of [1, -1]) {
        const to = all[(i + by + all.length) % all.length];
        if (to && to !== e.name) yield to;
      }
    }
    if (e.kind === "int") yield `(${slice(e)} + 1)`;
    if (e.kind === "bool") yield e.value === true ? "false" : "true";
    if (e.kind !== "app" || !a) return;
    if (e.opcode === "not") yield `(${slice(a)})`;
    if (b)
      for (const op of SWAPS[e.opcode ?? ""] ?? []) yield `((${slice(a)}) ${op} (${slice(b)}))`;
    if (
      b &&
      ["iadd", "isub", "union", "exclude", "intersect", "append", "setRemove"].includes(
        e.opcode ?? "",
      )
    )
      yield `(${slice(a)})`;
    if (b && ["with", "set", "setBy", "put"].includes(e.opcode ?? "")) yield `(${slice(a)})`;
    if (["and", "or"].includes(e.opcode ?? ""))
      for (const left of e.args ?? []) {
        const rest = (e.args ?? []).filter((x) => x !== left).map((x) => `(${slice(x)})`);
        if (rest.length > 0) yield `(${rest.join(` ${e.opcode} `)})`;
      }
    if (e.opcode === "assign" && b && a.name) yield `${a.name}' = ${a.name}`;
  }

  const out = new Map<string, Broken>();
  const add = (from: [number, number], to: string) => {
    const was = p.text.slice(...from);
    const text = p.text.slice(0, from[0]) + to + p.text.slice(from[1]);
    if (was === to || out.has(text)) return;
    const line = p.text.slice(0, from[0]).split("\n").length;
    const clean = (s: string) => s.replaceAll(own(""), "").replace(/\s+/g, " ").trim();
    out.set(text, { text, where: `${line} 行目: ${clean(was)} → ${clean(to)}` });
  };
  const defs = reachable(p, ["init", ...Object.keys(model.operations)]);
  const everywhere = new Set(p.declarations.map((d) => d.name));
  // A condition of the state alone means the same in every operation; one of an argument, in its own.
  const conditions = defs.map((d) =>
    [...expressions(d.expr)].flatMap((e) => (e.opcode === "ite" && e.args?.[0] ? [e.args[0]] : [])),
  );
  const atoms = (n: Node): Node[] =>
    ["and", "or", "not"].includes(n.opcode ?? "") ? (n.args ?? []).flatMap(atoms) : [n];
  const ofState = (n: Node) =>
    [...expressions(n)].every(
      (e) => e.kind !== "lambda" && (e.kind !== "name" || everywhere.has(e.name)),
    );
  const shared = conditions.flat().flatMap(atoms).filter(ofState).map(slice);
  defs.forEach((d, i) => {
    for (const e of expressions(d.expr)) for (const to of wrongs(e)) add(p.range(e), to);
    const mine = new Set([
      ...(conditions[i] ?? []).flatMap(atoms).filter(plain(d)).map(slice),
      ...shared,
    ]);
    for (const c of conditions[i] ?? []) {
      for (const to of ["true", "false"]) add(p.range(c), to);
      // Another condition mixed in: the slip that a swapped sign does not stand for.
      for (const other of mine)
        if (other !== slice(c))
          for (const how of ["or", "and"])
            for (const as of [`(${other})`, `not(${other})`])
              add(p.range(c), `((${slice(c)}) ${how} ${as})`);
    }
  });
  return [...out.values()];

  /** Speaks of nothing but the state and the definition's own arguments. */
  function plain(d: Node): (n: Node) => boolean {
    const params = d.expr?.kind === "lambda" ? (d.expr.params ?? []).map((x) => x.name) : [];
    return (n) =>
      [...expressions(n)].every(
        (e) =>
          e.kind !== "lambda" &&
          (e.kind !== "name" || everywhere.has(e.name) || params.includes(e.name ?? "")),
      );
  }
}

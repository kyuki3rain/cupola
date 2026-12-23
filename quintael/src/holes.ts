import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Model } from "./config.ts";
import { each, expressions, inTemp, parse, quint, reachable } from "./quint.ts";
import { anyOperation, depths, params, readTrace, type Trace } from "./trace.ts";

/**
 * Orders of operations that break a promise, and what the search never reached. It samples, so
 * finding nothing is no proof.
 */
export interface Findings {
  holes: { promise: string; trace: Trace }[];
  never: string[];
}

const BROKE = /invariant violated|\[violation\]/i;

/** Makes sure the model is one Quintael can drive. */
export async function vet(model: Model, promises: string[] = []): Promise<void> {
  const parsed = await parse(model.text, model.name, model.imports);
  const defs = new Set(parsed.declarations.filter((d) => d.kind === "def").map((d) => d.name));
  const ops = Object.keys(model.operations);
  const sets = Object.values(model.operations).flatMap((a) => Object.values(a));
  for (const name of ["init", ...ops, ...sets, ...promises, ...model.reaches])
    if (!defs.has(name)) throw new Error(`${model.name}.qnt に ${name} がありません`);
  for (const d of reachable(parsed, ["init", ...ops]))
    for (const e of expressions(d.expr))
      if (e.opcode === "oneOf")
        throw new Error(
          `${model.name}.qnt: ${d.name} の中で値を選んでいます。外から渡す引数にしてください`,
        );
}

/** Quint's own words, with what to do where they do not say it. */
const explain = (out: string) =>
  /QNT202/.test(out)
    ? `${out.trim()}\n同じ名前の変数が、import した二つのモデルにあるようです。変数の名前は、モデルをまたいで変えてください`
    : out.trim();

export const findHoles = (model: Model, promises: string[], seed: number): Promise<Findings> =>
  inTemp(async (dir) => {
    const file = join(dir, "quintael-drive.qnt");
    const ops = Object.entries(model.operations).map(([op, args]) => {
      const p = params(Object.keys(args));
      return `  action ${op}${p} = M::${op}${p}`;
    });
    const watched = [...promises, ...model.reaches].map((p) => `  val ${p} = M::${p}`);
    await writeFile(
      file,
      `${model.text}\nmodule quintael_drive {\n  import ${model.name} as M\n${ops.join("\n")}\n${[...new Set(watched)].join("\n")}\n  action init = M::init\n${anyOperation(model, "M")}\n}\n`,
    );
    const run = (steps: number, more: string[]) =>
      quint([
        ...["run", file, "--main", "quintael_drive", "--max-steps", `${steps}`],
        ...["--max-samples", `${model.samples}`, "--seed", `${seed}`, "--n-threads", "1", ...more],
      ]);
    // All at once first; only what breaks is looked at again, near first, for a short way there.
    const r = await run(model.steps, [
      ...(promises.length > 0 ? ["--invariants", ...promises] : []),
      ...(model.reaches.length > 0 ? ["--witnesses", ...model.reaches] : []),
    ]);
    if (r.code !== 0 && !BROKE.test(r.out)) throw new Error(explain(r.out));
    if (r.code !== 0) {
      const holes = await each(promises, async (promise, i) => {
        for (const depth of depths(model.steps)) {
          const out = join(dir, `${i}-${depth}.itf.json`);
          const r = await run(depth, ["--mbt", "--invariants", promise, "--out-itf", out]);
          if (r.code === 0) continue;
          if (!BROKE.test(r.out)) throw new Error(r.out.trim());
          return { promise, trace: await readTrace(model, out) };
        }
        return undefined;
      });
      return { holes: holes.filter((h) => h !== undefined), never: [] };
    }
    const never = model.reaches.filter((w) => {
      const n = new RegExp(`^${w} was (?:observed|witnessed) in (\\d+) `, "m").exec(r.out)?.[1];
      if (n === undefined) throw new Error(`Quint の出力を読めません:\n${r.out.trim()}`);
      return n === "0";
    });
    return { holes: [], never };
  }, model.imports);

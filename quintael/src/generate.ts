import { existsSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Model } from "./config.ts";
import { BROKEN, type Broken, breakings } from "./mutate.ts";
import { each, inTemp, quint } from "./quint.ts";
import {
  anyOperation,
  calls,
  depths,
  fits,
  params,
  readTrace,
  replay,
  type Trace,
} from "./trace.ts";

export interface Suite {
  /** Tests there were already that the model still agrees with, as they were. */
  kept: Trace[];
  added: Trace[];
  /** How many ways of breaking the model were tried, leaving out what is no model at all. */
  tried: number;
  /** Those no order of operations told apart: harmless, or not seen from outside. */
  missed: string[];
}

// Fixed numbers: the result does not hang on the machine. How many are searched for before what was
// found is tried on the rest; how many tests are tried at once on those still not told apart; and
// how many tries share one run of Quint, which gets slow out of proportion with more.
const SEARCHES = 8;
const TESTS = 4;
const TRIES = 40;

/**
 * Tests that tell the model from every broken one that can be told apart: Quint runs the two side
 * by side and gives an order of operations after which something else is seen. Tests there were
 * before stay when they still hold, and only what they do not tell apart gets new ones.
 */
export const generate = (model: Model, seed: number, before: Trace[] = []): Promise<Suite> =>
  inTemp(async (dir) => {
    const kept = await holding(model, before, join(dir, "quintael-kept"));
    const all = await breakings(model);
    const starts = await telling(model, all, [], dir);
    const real = all.filter((_, i) => starts[i] !== undefined);
    if (real.length === 0) throw new Error(`${model.name}: 動く壊し方を一つも作れませんでした`);
    // What the kept ones tell apart needs nothing new.
    const open = (await sift(model, real, kept, dir)).left;
    const found: Trace[] = [];
    const missed = new Set<Broken>();
    let left = open;
    while (left.length > 0) {
      const now = left.slice(0, SEARCHES);
      const ways = await each(now, (b, i) => search(model, b, seed, join(dir, `quintael-s${i}`)));
      const known = new Set([...kept, ...found].map((t) => calls(model, t, "M").join()));
      const fresh: Trace[] = [];
      for (const way of ways) {
        const key = way && calls(model, way, "M").join();
        if (!way || !key || known.has(key)) continue;
        fresh.push(way);
        known.add(key);
      }
      found.push(...fresh);
      left = (await sift(model, left, fresh, dir)).left;
      // Not told apart even by what was found for it: there is no test for it.
      for (const b of now) if (left.includes(b)) missed.add(b);
      left = left.filter((b) => !missed.has(b));
    }
    // Long ones first, as they tell more apart; then once more backwards, to drop what later ones
    // made needless.
    const rest = open.filter((b) => !missed.has(b));
    const long = [...found].sort((a, b) => b.states.length - a.states.length);
    const some = (await sift(model, rest, long, dir)).chosen;
    const added = (await sift(model, rest, some.reverse(), dir)).chosen;
    return {
      kept,
      added: found.filter((t) => added.includes(t)),
      tried: real.length,
      missed: real.filter((b) => missed.has(b)).map((b) => b.where),
    };
  }, model.imports);

/**
 * Tries the tests in their order, a few at a time, each on the broken models none before it told
 * apart: those that told one, and the models that are left.
 */
async function sift(model: Model, all: Broken[], tests: Trace[], dir: string) {
  const chosen: Trace[] = [];
  let left = all;
  for (let i = 0; i < tests.length && left.length > 0; i += TESTS) {
    const now = tests.slice(i, i + TESTS);
    const told = await telling(model, left, now, dir);
    let by = told.map((t) => new Set(t)).filter((t) => t.size > 0);
    while (by.length > 0) {
      const counts = now.map((_, t) => by.filter((s) => s.has(t)).length);
      const best = counts.indexOf(Math.max(...counts));
      chosen.push(now[best] as Trace);
      by = by.filter((s) => !s.has(best));
    }
    left = left.filter((_, k) => told[k]?.length === 0);
  }
  return { chosen, left };
}

/** The tests from before whose every step the model still agrees with. */
async function holding(model: Model, before: Trace[], file: string): Promise<Trace[]> {
  const known = before.filter((t) => fits(model, t));
  if (known.length === 0) return [];
  const ops = Object.entries(model.operations).map(([op, args]) => {
    const p = params(Object.keys(args));
    return `  action ${op}${p} = M::${op}${p}`;
  });
  // One file each, so that one speaking of a value the model no longer has takes no other with it.
  const holds = await each(known, async (t, i) => {
    const one = `${file}.${i}.qnt`;
    await writeFile(
      one,
      `${model.text}\nmodule again {\n  import ${model.name} as M\n${ops.join("\n")}\n  action init = M::init\n  run keptTest = ${replay(model, t, "M")}\n}\n`,
    );
    return (await quint(["test", one, "--main", "again", "--max-samples", "1"])).code === 0;
  });
  return known.filter((_, i) => holds[i]);
}

/** What drives the model and a broken one side by side, under names of their own. */
function pair(model: Model, b: Broken, n: string): { module: string; driver: string } {
  const ops = Object.entries(model.operations).map(([op, args]) => {
    const p = params(Object.keys(args));
    return `  action ${op}${n}${p} = all { M::${op}${p}, B${n}::${op}${p} }`;
  });
  const same = model.observe.map((path) => `M::${path} == B${n}::${BROKEN}${n}_${path}`);
  return {
    module: b.text.replaceAll(new RegExp(`\\b${BROKEN}(?=_|\\b)`, "g"), `${BROKEN}${n}`),
    driver: `  import ${BROKEN}${n} as B${n}
${ops.join("\n")}
  action init${n} = all { M::init, B${n}::init }
  val same${n} = ${same.join(" and ")}`,
  };
}

/** A difference, looked for as far as told first, then near first for a short way there. */
async function search(model: Model, b: Broken, seed: number, file: string) {
  const { module, driver } = pair(model, b, "");
  await writeFile(
    `${file}.qnt`,
    `${model.text}\n${module}\nmodule both {\n  import ${model.name} as M\n${driver}\n${anyOperation(model, "M")}\n}\n`,
  );
  const differs = async (depth: number, samples: number) => {
    const out = `${file}-${depth}-${samples}.itf.json`;
    await rm(out, { force: true });
    const r = await quint([
      ...["run", `${file}.qnt`, "--main", "both", "--mbt", "--invariants", "same"],
      ...["--max-steps", `${depth}`, "--max-samples", `${samples}`, "--seed", `${seed}`],
      ...["--n-threads", "1", "--verbosity", "0", "--out-itf", out],
    ]);
    return r.code !== 0 && existsSync(out) ? readTrace(model, out) : undefined;
  };
  const far = await differs(model.steps, model.samples);
  if (!far) return undefined;
  for (const depth of depths(far.states.length - 1)) {
    // A tenth is enough here: what it misses costs a longer way there, not the difference.
    const near = await differs(depth, Math.ceil(model.samples / 10));
    if (near) return near;
  }
  return far;
}

/**
 * Which of the tests see that each model is broken: their numbers. With no tests, whether it is a
 * model that starts at all: undefined when not.
 */
async function telling(model: Model, all: Broken[], traces: Trace[], dir: string) {
  const batches: Broken[][] = [];
  const size = Math.floor(TRIES / Math.max(1, traces.length));
  for (let i = 0; i < all.length; i += size) batches.push(all.slice(i, i + size));
  const ask = async (batch: Broken[], name: string): Promise<(number[] | undefined)[]> => {
    const pairs = batch.map((b, k) => ({ k, ...pair(model, b, `${k}`) }));
    const runs = pairs.flatMap(({ k }) => [
      ...(traces.length === 0 ? [`  run k${k}_startTest = init${k}`] : []),
      ...traces.map((t, i) => {
        const steps = calls(model, t, "M", `${k}`).map((c) => `.then(${c}).expect(same${k})`);
        return `  run k${k}_t${i}Test = init${k}.expect(same${k})${steps.join("")}`;
      }),
    ]);
    const file = join(dir, `${name}.qnt`);
    await writeFile(
      file,
      `${[model.text, ...pairs.map((p) => p.module)].join("\n")}\nmodule pairs {\n  import ${model.name} as M\n${[...pairs.map((p) => p.driver), ...runs].join("\n")}\n}\n`,
    );
    const r = await quint([
      ...["test", file, "--main", "pairs", "--max-samples", "1", "--seed", "1", "--verbosity", "2"],
    ]);
    if (/(parsing|typechecking) failed/.test(r.out)) {
      // One that is no model at all takes the others with it, until it is alone.
      if (batch.length === 1) return [undefined];
      const half = batch.length >> 1;
      return [
        ...(await ask(batch.slice(0, half), `${name}l`)),
        ...(await ask(batch.slice(half), `${name}r`)),
      ];
    }
    const failed = [...r.out.matchAll(/^\s*\d+\) k(\d+)_(start|t\d+)Test/gm)];
    if (r.code !== 0 && failed.length === 0)
      throw new Error(`Quint が止まりました:\n${r.out.trim()}`);
    return batch.map((_, k) => {
      const mine = failed.filter((x) => Number(x[1]) === k).map((x) => x[2] as string);
      return mine.includes("start")
        ? undefined
        : [...new Set(mine)].map((t) => Number(t.slice(1))).sort((a, b) => a - b);
    });
  };
  return (await each(batches, (b, i) => ask(b, `quintael-t${i}`))).flat();
}

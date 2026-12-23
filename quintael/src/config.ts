import { readdir, readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { parse } from "yaml";

export const HOME = ".quintael";
export const CONFIG = `${HOME}/config.yml`;

export interface Config {
  root: string;
  /** Where the models are, each a `<name>.qnt` with a `<name>.yml` beside it. */
  models: string;
  /** Where the generated tests go, a directory for each model. */
  tests: string;
  /** Run last by `check`, if there is one. */
  test?: string;
  seed: number | "random";
}

/** What is told of a model: nothing about what will implement it, or how. */
export interface Model {
  name: string;
  text: string;
  /** The files it imports, directly or not, by name: the same text, so the same model. */
  imports: Record<string, string>;
  /** What can be done from outside, and the definition each argument is taken from. */
  operations: Record<string, Record<string, string>>;
  /** What can be seen from outside: paths into the model's variables. With none, it gets no tests. */
  observe: string[];
  /** Definitions that must come true at some point, or the search has shown nothing. */
  reaches: string[];
  steps: number;
  samples: number;
}

const NAME = /^[A-Za-z]\w*$/;
const PATH = /^[A-Za-z]\w*(\.[A-Za-z]\w*)*$/;
const RESERVED = ["init", "step", "same"];

const isMap = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

async function readMap(path: string, known: string[]): Promise<Record<string, unknown>> {
  const y: unknown = parse(await readFile(path, "utf8")) ?? {};
  if (!isMap(y)) throw new Error(`${path}: 形が違います`);
  const odd = Object.keys(y).filter((k) => !known.includes(k));
  if (odd.length > 0) throw new Error(`${path}: 知らない項目です: ${odd.join(", ")}`);
  return y;
}

export async function loadConfig(root: string): Promise<Config> {
  const path = join(root, CONFIG);
  const y = await readMap(path, ["models", "tests", "test", "seed"]).catch((e) => {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    throw new Error(`${CONFIG} がありません（quintael init）`);
  });
  const text = (key: string, or: string) => {
    const v = y[key] ?? or;
    if (typeof v !== "string") throw new Error(`${path}: ${key} は文字です`);
    return v;
  };
  const seed = y.seed ?? 1;
  if (seed !== "random" && !(Number.isSafeInteger(seed) && Number(seed) >= 0))
    throw new Error(`${path}: seed は 0 以上の整数か random です`);
  const test = text("test", "");
  return {
    root,
    models: text("models", `${HOME}/models`),
    tests: text("tests", `${HOME}/tests`),
    ...(test === "" ? {} : { test }),
    seed: seed as number | "random",
  };
}

export async function loadModels(config: Config): Promise<Model[]> {
  const dir = join(config.root, config.models);
  const files = await readdir(dir).catch(() => []);
  const told = files.filter((f) => f.endsWith(".yml")).sort();
  const models = await Promise.all(
    told.map((f) => loadModel(join(dir, f), f.slice(0, -".yml".length))),
  );
  const untold = files.find(
    (f) => f.endsWith(".qnt") && !told.includes(yml(f)) && !models.some((m) => f in m.imports),
  );
  if (untold)
    throw new Error(
      `${config.models}/${untold} の横に ${yml(untold)} が無く、import しているモデルもありません`,
    );
  return models;
}

/** The files a model is made of besides its own. They sit beside it. */
async function importsOf(path: string, text: string): Promise<Record<string, string>> {
  const found: Record<string, string> = {};
  const visit = async (of: string) => {
    for (const [, from = ""] of of.matchAll(/^\s*(?:import|export)\b[^"\n]*\bfrom\s*"([^"]*)"/gm)) {
      const file = `${/^\.\/(\w+)$/.exec(from)?.[1] ?? ""}.qnt`;
      if (file === ".qnt")
        throw new Error(`${path}: import できるのは、隣のファイル（"./名前"）です: ${from}`);
      if (file in found || file === basename(path)) continue;
      const other = await readFile(join(dirname(path), file), "utf8").catch(() => undefined);
      if (other === undefined) throw new Error(`${path}: import する ${file} がありません`);
      found[file] = other;
      await visit(other);
    }
  };
  await visit(text);
  return Object.fromEntries(Object.entries(found).sort(([a], [b]) => (a < b ? -1 : 1)));
}
const yml = (qnt: string) => `${qnt.slice(0, -".qnt".length)}.yml`;

async function loadModel(path: string, name: string): Promise<Model> {
  const y = await readMap(path, ["operations", "observe", "reaches", "steps", "samples"]);
  const fail = (what: string): never => {
    throw new Error(`${path}: ${what}`);
  };
  const list = (key: string, form: RegExp): string[] => {
    const v = y[key] ?? [];
    if (!Array.isArray(v) || !v.every((x) => typeof x === "string" && form.test(x)))
      return fail(`${key} は名前の並びです`);
    return v as string[];
  };
  const count = (key: string, or: number): number => {
    const v = y[key] ?? or;
    return Number.isSafeInteger(v) && Number(v) > 0 ? Number(v) : fail(`${key} は正の整数です`);
  };
  if (!NAME.test(name)) fail("ファイルの名前は Quint のモジュール名と同じにします");
  if (!isMap(y.operations) || Object.keys(y.operations).length === 0)
    return fail("operations がありません");
  const operations: Model["operations"] = {};
  for (const [op, args] of Object.entries(y.operations)) {
    const from = args ?? {};
    if (!NAME.test(op) || RESERVED.includes(op)) fail(`操作の名前に使えません: ${op}`);
    if (!isMap(from)) return fail(`${op} の引数は「名前: 値の集合」です`);
    for (const [a, v] of Object.entries(from))
      if (!NAME.test(a) || typeof v !== "string" || !NAME.test(v))
        fail(`${op} の引数 ${a} には、モデルで定義した集合の名前を書きます`);
    operations[op] = from as Record<string, string>;
  }
  const observe = list("observe", PATH);
  const qnt = path.replace(/\.yml$/, ".qnt");
  const text = await readFile(qnt, "utf8");
  const imports = await importsOf(qnt, text);
  if (observe.length > 0 && Object.values(imports).some((t) => /^\s*var\s/m.test(t)))
    fail(
      "状態を持つモデルを import したモデルからは、まだテスト群を作れません。約束だけを確かめるなら observe を消してください",
    );
  return {
    name,
    text,
    imports,
    operations,
    observe,
    reaches: list("reaches", NAME),
    steps: count("steps", 10),
    samples: count("samples", 20000),
  };
}

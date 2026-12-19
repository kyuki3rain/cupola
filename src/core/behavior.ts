import { parse } from "yaml";

export const BEHAVIORS = ".cupola/behaviors";

/** One example of a behavior: the inputs before it, the input, and the output it gives. */
export interface Example {
  name: string;
  before: unknown[];
  input: unknown;
  output: unknown;
}

/** "condition → result" at one entrance. Its examples are its test. */
export interface Behavior {
  /** `<entrance>/<name>`, its path under .cupola/behaviors without `.yaml`. */
  id: string;
  label: string;
  condition: string;
  result: string;
  examples: Example[];
}

const SEGMENT = /^[\p{L}\p{N}][\p{L}\p{N}_.-]*$/u;

/** The behavior id of a path under .cupola/behaviors, or undefined for any other file. */
export function behaviorIdOf(path: string): string | undefined {
  const m = /^\.cupola\/behaviors\/([^/]+)\/([^/]+)\.ya?ml$/.exec(path);
  if (!m?.[1] || !m[2] || !SEGMENT.test(m[1]) || !SEGMENT.test(m[2])) return undefined;
  return `${m[1]}/${m[2]}`;
}

export const entranceOf = (id: string) => id.split("/")[0] ?? id;

export function parseBehavior(id: string, source: string): Behavior {
  const fail = (why: string): never => {
    throw new Error(`振る舞い ${id}: ${why}`);
  };
  const raw = parse(source) as Record<string, unknown> | null;
  if (!raw || typeof raw !== "object") fail("中身が空です");
  const r = raw as Record<string, unknown>;
  const unknown = Object.keys(r).filter(
    (k) => !["label", "condition", "result", "examples"].includes(k),
  );
  if (unknown.length > 0) fail(`知らない項目 ${unknown.join(", ")}`);
  const str = (k: string) =>
    typeof r[k] === "string" && (r[k] as string).trim() !== ""
      ? (r[k] as string)
      : fail(`${k} がありません`);
  if (!Array.isArray(r.examples) || r.examples.length === 0) fail("examples が一つもありません");
  const examples = (r.examples as unknown[]).map((e, i): Example => {
    if (!e || typeof e !== "object") return fail(`examples[${i}] が組ではありません`);
    const x = e as Record<string, unknown>;
    if (!("input" in x) || !("output" in x)) fail(`examples[${i}] に input と output が要ります`);
    if (x.before !== undefined && !Array.isArray(x.before)) fail(`examples[${i}].before は列です`);
    return {
      name: typeof x.name === "string" ? x.name : `${i + 1}`,
      before: (x.before as unknown[] | undefined) ?? [],
      input: x.input,
      output: x.output,
    };
  });
  const names = examples.map((e) => e.name);
  const twice = names.find((n, i) => names.indexOf(n) !== i);
  if (twice) fail(`例の名前 ${twice} が重なっています`);
  return { id, label: str("label"), condition: str("condition"), result: str("result"), examples };
}

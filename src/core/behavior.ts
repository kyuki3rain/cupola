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

/** One behavior that differs between two versions of the documents, said for people. */
export interface Change {
  id: string;
  text: string;
}

/** What changed between two versions of the behaviors, worked out rather than written by hand. */
export function changesOf(before: Behavior[], after: Behavior[]): Change[] {
  const old = new Map(before.map((b) => [b.id, b]));
  const now = new Map(after.map((b) => [b.id, b]));
  const out: Change[] = [];
  for (const id of [...new Set([...old.keys(), ...now.keys()])].sort()) {
    const a = old.get(id);
    const b = now.get(id);
    if (a && b) {
      const parts: string[] = [];
      if (a.condition !== b.condition) parts.push(`条件「${a.condition}」→「${b.condition}」`);
      if (a.result !== b.result) parts.push(`結果「${a.result}」→「${b.result}」`);
      const names = exampleChanges(a.examples, b.examples);
      if (names.length > 0) parts.push(`例（${names.join("、")}）`);
      if (a.label !== b.label) parts.push(`名前「${a.label}」→「${b.label}」`);
      if (parts.length > 0) out.push({ id, text: `変更 ${b.label}: ${parts.join("、")}` });
    } else if (b) out.push({ id, text: `追加 ${b.label}: ${b.condition} → ${b.result}` });
    else if (a) out.push({ id, text: `削除 ${a.label}: ${a.condition} → ${a.result}` });
  }
  return out;
}

function exampleChanges(before: Example[], after: Example[]): string[] {
  const same = (a: Example, b: Example) => JSON.stringify(a) === JSON.stringify(b);
  const out: string[] = [];
  for (const b of after) {
    const a = before.find((x) => x.name === b.name);
    if (!a) out.push(`${b.name} を追加`);
    else if (!same(a, b)) out.push(`${b.name} を変更`);
  }
  for (const a of before) if (!after.some((x) => x.name === a.name)) out.push(`${a.name} を削除`);
  return out;
}

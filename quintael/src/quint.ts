import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { availableParallelism, tmpdir } from "node:os";
import { dirname, join } from "node:path";

const require = createRequire(import.meta.url);
const manifest = require.resolve("@informalsystems/quint/package.json");
const { version, bin } = require(manifest) as {
  version: string;
  bin: string | Record<string, string>;
};
const QUINT = join(dirname(manifest), typeof bin === "string" ? bin : (bin.quint ?? ""));
export const quintVersion = version;

export function quint(args: string[]): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [QUINT, ...args],
      { maxBuffer: 1 << 28, env: { ...process.env, NO_COLOR: "1" } },
      (e, stdout, stderr) =>
        resolve({ code: e ? (typeof e.code === "number" ? e.code : 1) : 0, out: stdout + stderr }),
    );
  });
}

/** Applies `work` to all, a few at a time; the results keep the order of `items`. */
export async function each<T, R>(items: T[], work: (item: T, i: number) => Promise<R>) {
  const out = new Array<R>(items.length);
  let next = 0;
  const lanes = Math.min(items.length, Math.max(1, availableParallelism() - 1), 8);
  await Promise.all(
    Array.from({ length: lanes }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await work(items[i] as T, i);
      }
    }),
  );
  return out;
}

/**
 * A place for the files Quint reads and writes, gone when `work` is done, with `files` in it. Our
 * own are named `quintael-…` there, so that no import finds one of them instead.
 */
export async function inTemp<T>(
  work: (dir: string) => Promise<T>,
  files: Record<string, string> = {},
): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "quintael-"));
  try {
    for (const [f, text] of Object.entries(files)) await writeFile(join(dir, f), text);
    return await work(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** The parts of Quint's syntax tree that are used here. */
export interface Node {
  id: number;
  kind: string;
  name?: string;
  opcode?: string;
  value?: unknown;
  args?: Node[];
  expr?: Node;
  opdef?: Node;
  params?: { name: string }[];
  type?: { kind: string; fields?: { fields?: { fieldName: string; fieldType: Unit }[] } };
}
interface Unit {
  kind: string;
  fields?: { fields?: unknown[] };
}
export interface Parsed {
  text: string;
  declarations: Node[];
  /** The text of a node: from, and up to but not including. */
  range(node: Node): [number, number];
}

export const parse = (
  text: string,
  module: string,
  imports: Record<string, string>,
): Promise<Parsed> =>
  inTemp(async (dir) => {
    const file = join(dir, "quintael-m.qnt");
    const [ir, map] = [join(dir, "ir.json"), join(dir, "map.json")];
    await writeFile(file, text);
    const r = await quint(["parse", file, "--out", ir, "--source-map", map]);
    if (r.code !== 0) throw new Error(`${module}.qnt を読めません:\n${r.out.trim()}`);
    const tree = JSON.parse(await readFile(ir, "utf8")) as {
      modules: { name: string; declarations: Node[] }[];
    };
    const places = JSON.parse(await readFile(map, "utf8")) as {
      map: Record<string, [number, { index: number }, { index: number } | undefined]>;
    };
    const found = tree.modules.find((m) => m.name === module);
    if (!found || (text.match(/^\s*module\s+\w+/gm) ?? []).length > 1)
      throw new Error(`${module}.qnt にはモジュール ${module} を一つだけ書きます`);
    return {
      text,
      declarations: found.declarations,
      range: (node) => {
        const p = places.map[node.id];
        if (!p) throw new Error(`Quint が ${node.kind} の場所を教えません`);
        return [p[1].index, (p[2] ?? p[1]).index + 1];
      },
    };
  }, imports);

/** Every expression under a node, the node itself included. */
export function* expressions(node: Node | undefined): Generator<Node> {
  if (!node) return;
  yield node;
  for (const a of node.args ?? []) yield* expressions(a);
  yield* expressions(node.opdef);
  yield* expressions(node.expr);
}

/** The definitions the given ones are made of, themselves included. */
export function reachable(parsed: Parsed, from: string[]): Node[] {
  const defs = new Map(
    parsed.declarations.filter((d) => d.kind === "def").map((d) => [d.name ?? "", d]),
  );
  const seen = new Set<Node>();
  const visit = (name: string) => {
    const d = defs.get(name);
    if (!d || seen.has(d)) return;
    seen.add(d);
    for (const e of expressions(d.expr)) visit((e.kind === "app" ? e.opcode : e.name) ?? "");
  };
  from.forEach(visit);
  return parsed.declarations.filter((d) => seen.has(d));
}

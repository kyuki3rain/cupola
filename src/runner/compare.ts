import { isDeepStrictEqual } from "node:util";

const show = (v: unknown) => (typeof v === "string" ? JSON.stringify(v) : JSON.stringify(v));

/** Why `actual` differs from what `expected` asks for, field by field; undefined when it does not. */
export function differences(
  expected: Record<string, unknown>,
  actual: Record<string, unknown>,
  keys: string[],
  norm: (key: string, v: unknown) => unknown = (_, v) => v,
): string | undefined {
  const unknown = Object.keys(expected).filter((k) => !keys.includes(k));
  if (unknown.length > 0)
    return `output に知らない項目 ${unknown.join(", ")}（使えるのは ${keys.join(", ")}）`;
  const out: string[] = [];
  for (const k of keys) {
    if (!(k in expected)) continue;
    const want = norm(k, expected[k]);
    const got = norm(k, actual[k]);
    if (!isDeepStrictEqual(want, got)) out.push(`${k}: 期待 ${show(want)} / 実際 ${show(got)}`);
  }
  return out.length > 0 ? out.join("\n") : undefined;
}

export const asRecord = (v: unknown, what: string): Record<string, unknown> => {
  if (v && typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>;
  throw new Error(`${what} は組（キーと値）で書いてください`);
};

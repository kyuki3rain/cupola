import { isDeepStrictEqual } from "node:util";
import { t } from "../say.ts";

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
    return t(
      `unknown keys in output: ${unknown.join(", ")} (it takes ${keys.join(", ")})`,
      `output に知らない項目 ${unknown.join(", ")}（使えるのは ${keys.join(", ")}）`,
    );
  const out: string[] = [];
  for (const k of keys) {
    if (!(k in expected)) continue;
    const want = norm(k, expected[k]);
    const got = norm(k, actual[k]);
    if (!isDeepStrictEqual(want, got))
      out.push(
        t(
          `${k}: expected ${show(want)} / got ${show(got)}`,
          `${k}: 期待 ${show(want)} / 実際 ${show(got)}`,
        ),
      );
  }
  return out.length > 0 ? out.join("\n") : undefined;
}

export const asRecord = (v: unknown, what: string): Record<string, unknown> => {
  if (v && typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>;
  throw new Error(
    t(`Write ${what} as keys and values`, `${what} は組（キーと値）で書いてください`),
  );
};

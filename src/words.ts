/**
 * 人が言った言葉。Claude Code のフックが、人の発言をそのまま書き足す。
 * git の共通フォルダに置くので、コミットにも枝にも出ず、どのワークツリーからも同じものが見える。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { plain } from "./formats.ts";
import type { Tower } from "./tower.ts";

export interface Word {
  at: string;
  via: "フック" | "手入力";
  by?: string;
  text: string;
}
const fileOf = (t: Tower) => join(t.store, "words.jsonl");

export function hear(t: Tower, text: string, via: Word["via"], by?: string): void {
  if (text.trim() === "") return;
  mkdirSync(dirname(fileOf(t)), { recursive: true });
  appendFileSync(fileOf(t), `${JSON.stringify({ at: new Date().toISOString(), via, ...(by ? { by } : {}), text })}\n`);
}

export function wordsOf(t: Tower): Word[] {
  if (!existsSync(fileOf(t))) return [];
  return readFileSync(fileOf(t), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Word);
}

/** その引用を含む、いちばん新しい発言。 */
export const saidIn = (words: Word[], quote: string) =>
  words.findLast((w) => plain(w.text).includes(plain(quote)));

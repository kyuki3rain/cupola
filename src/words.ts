/**
 * 人が言った言葉。Claude Code のフックが、人の発言をそのまま書き足す。
 * git の共通フォルダに置くので、コミットにも枝にも出ず、どのワークツリーからも同じものが見える。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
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

/**
 * フックに来た文から、人が打った言葉だけを残す。
 * このフックは、裏で動くサブエージェントの報告や、別のセッションからの知らせでも動く。貼り付けた文も、本人の言葉とは限らない。
 */
export function spoken(prompt: string): string {
  const own = prompt
    .replace(/<pasted_content\b[^>]*>[\s\S]*?<\/pasted_content\b[^>]*>/g, "")
    .replace(/<(system-reminder|ide_\w+)\b[^>]*>[\s\S]*?<\/\1>/g, "")
    .trim();
  const sent = /^(<(task-notification|agent-message|teammate-message|cross-session-message)\b|\[SYSTEM NOTIFICATION|Another Claude session sent)/;
  return sent.test(own) ? "" : own;
}

export function hear(t: Tower, text: string, via: Word["via"], by?: string): void {
  if (text.trim() === "") return;
  mkdirSync(dirname(fileOf(t)), { recursive: true });
  appendFileSync(fileOf(t), `${JSON.stringify({ at: new Date().toISOString(), via, ...(by ? { by } : {}), text })}\n`);
}

export function wordsOf(t: Tower): Word[] {
  if (!existsSync(fileOf(t))) return [];
  return readFileSync(fileOf(t), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Word);
}

/** その引用を含む、いちばん新しい発言。`after` より前のものは数えない。 */
export const saidIn = (words: Word[], quote: string, after = "") =>
  words.findLast((w) => w.at > after && plain(w.text).includes(plain(quote)));

/** 合意やマージの言葉が、前のものの使い回しでないかを見るための時刻。 */
export interface Times {
  opened?: string;
  agreed?: string;
  /** 合意の後で、最初に cupola test が通った時。 */
  passed?: string;
}
const timesFile = (t: Tower, epic: string) => join(t.store, "epics", `${epic}.json`);
export const timesOf = (t: Tower, epic: string): Times =>
  existsSync(timesFile(t, epic)) ? JSON.parse(readFileSync(timesFile(t, epic), "utf8")) : {};
export function setTimes(t: Tower, epic: string, times: Times): void {
  mkdirSync(dirname(timesFile(t, epic)), { recursive: true });
  writeFileSync(timesFile(t, epic), JSON.stringify(times));
}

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

/**
 * マージしてよいと言っているか。「いいね」だけでは足りない。
 * 「件数も入れて」のような頼みと、「まだ入れないで」「マージしていいの？」は違う。
 */
export function isGo(text: string): boolean {
  const s = text.normalize("NFKC").toLowerCase();
  return YES.test(s) && !isNo(s);
}
const YES = /マージ(して|しちゃ|しと|しよ|お願|で(いい|ok|お願)|ok|よろしく|どうぞ|頼)|(^|[、。!！,.\s]|いいね|よし|うん|ok|やっぱり?|じゃあ?|これで|このまま|そのまま|もう|(メイン|main|master|本番)に?)入れ(て(?!ない|(も)?(い|良|よ)い[?？])|ちゃ|と(いて|こ))|\b(merge (it|this)|ship it|go ahead and merge)\b/;
/** 入れるのを止める言葉か。 */
export function isNo(text: string): boolean {
  const s = text.normalize("NFKC").toLowerCase();
  return /(入れ|マージし|取り込ま|反映し)(ない|ず|るのは?(待|まだ|後|あと))|まだ[^。、!！]*(入れ|マージ)|マージ(は|も)?[^。、!！]*(待って|まだ|あとで|後で|前に)|(don't|do not|not yet)[^.]*merge/.test(s);
}

/** 合意やマージの言葉が、前のものの使い回しでないかを見るための時刻。 */
export interface Times {
  opened?: string;
  agreed?: string;
  /** 今の中身で、最初に cupola test が通った時。人に見せられるのは、ここから。 */
  shown?: { of: string; at: string };
  /** 直す所が無くなった時の、枝の先頭。片方のリポジトリだけ入った後は、差が消えて計算し直せないので使う。 */
  ready?: string[];
  /** マージしてよいと言われた言葉。検査待ちの後で、聞き直さずに続きをする。 */
  go?: { words: string; at: string; heads: string[] };
  /** 入れるのを止められた時。これより前の言葉では、もう入れない。 */
  stopped?: string;
}
const timesFile = (t: Tower, epic: string) => join(t.store, "epics", `${epic}.json`);
export const timesOf = (t: Tower, epic: string): Times =>
  existsSync(timesFile(t, epic)) ? JSON.parse(readFileSync(timesFile(t, epic), "utf8")) : {};
export function setTimes(t: Tower, epic: string, times: Times): void {
  mkdirSync(dirname(timesFile(t, epic)), { recursive: true });
  writeFileSync(timesFile(t, epic), JSON.stringify(times));
}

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
 * 迷う言い方は、数えない。もう一度聞けば済む。
 */
export function isGo(text: string): boolean {
  const s = flat(text).replace(ASKED, "$1");
  return !DENIED.test(s) && !WONDERED.test(s) && GO.test(s);
}
const flat = (text: string) => text.normalize("NFKC").toLowerCase().replaceAll("’", "'");
/** 頼み方が問いの形なだけ。「マージしてもらえますか？」 */
const ASKED = /(て)(もらえ|くれ|いただけ|頂け)(ます|る|ない|ません)?(か)?(な)?[?？]?(?=$|[。、!！\s])/g;
const DENIED = /(マージ|入れ|取り込)[^。、,!！\n]*(ない|なく|な(?=$|[。、!！\s])|ず(?=$|[に。、!！\s])|だめ|ダメ|駄目|いけな|禁止|やめ|止め|待[っつち]|まだ|あとで|後で|前に|不要)|まだ[^。、,!！\n]*(入れ|マージ|取り込)(?!て(?=$|[。、!！\s]))|(don't|do not|not yet|never)[^.]*merge/;
const WONDERED = /(マージ|入れ|取り込)[^。、,!！\n]*([?？]|かな|っけ|(です|ます|した|の)か)|\b(should|did|have|is|was|can) (i|we|you|it)\b[^.]*\?/;
const END = String.raw`(?=$|[。、.,!！~〜ー\s]|ね|よ|ください|下さい|お?願い|ok|いい|良い|よい|大丈夫|しまって|おいて)`;
const GO = new RegExp(
  [
    String.raw`マージ(を|は)?(し(て|ちゃって|といて|とこう?|よう?|ましょう?)|お?願い|でお?願い|で(ok|いい|よろしく)|ok|よろしく|どうぞ|頼む?|頼みます)?${END}`,
    // 「件数も入れて」と分けるため、入れるものを言っていない時だけ。
    String.raw`(^|[、。!！,.\s]|いいね|よし|うん|はい|ok|やっぱり?|じゃあ?|これで|それで|このまま|そのまま|もう|(メイン|main|master|本番)\s*[にへ]?\s*)(入れ|取り込ん)(て|ちゃって|で|といて|どいて|とこう?|ちゃおう?)${END}`,
    String.raw`\b(merge (it|this|now)|ship it|go ahead and merge|please merge)\b`,
  ].join("|"),
);
/** 入れるのを止める言葉か。検査を待つ間などに言われたら、もう一度聞く。広めに取る。 */
export function isNo(text: string): boolean {
  const s = flat(text);
  return DENIED.test(s) || /やめ|待って|待った|止め|とめて|ストップ|中止|保留|取り消|キャンセル|\b(stop|hold on|hold off|wait|cancel)\b/.test(s);
}

/** 合意やマージの言葉が、前のものの使い回しでないかを見るための時刻。 */
export interface Times {
  opened?: string;
  agreed?: string;
  /** 今の中身で、最初に cupola test が通った時。人に見せられるのは、ここから。 */
  shown?: { of: string; at: string };
  /** マージしてよいと言われた言葉と、その時の全部のリポジトリの先頭。検査待ちの後で、聞き直さずに続きをする。`stuck` は、前に入れられなかった訳。 */
  go?: { words: string; at: string; heads: string[]; stuck?: string[] };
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

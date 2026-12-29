/** Cupola と Bessemer の共通フォーマット（shared/README.md）を読む。ほかのファイルには頼らない。 */
import { createHash } from "node:crypto";

/** 誰が決めたかの付いた一行。 */
export interface Item {
  by: "人" | "AI";
  text: string;
  /** 人なら本人の言葉、AI なら理由。 */
  because: string;
  /** 本人が理由も言っていれば、その言葉。AI の理由は `because`。 */
  why?: string;
  /** `→` の後ろの、決定の id。 */
  to?: string;
  /** `→ id（決まり、決まり）` の、その決定が効く決まり。 */
  over?: string[];
}
export interface Epic {
  title: string;
  case: string;
  /** ケースの住所。手元のファイルなら無い。 */
  caseUrl?: string;
  /** これを入れたら、ケースが解決するか。 */
  solves: boolean;
  projects: string[];
  model: boolean;
  /** 捨てるプロトタイプを先に触ってもらうか。作らなければ、出来上がりを一度だけ触ってもらう。 */
  prototype: boolean;
  does: Item[];
  doesNot: Item[];
}
/** 前提、もし、ならばの一場面。AEL の `scenario.Scenario` から読む。 */
export interface Scenario {
  id: string;
  title: string;
  given: string[];
  when: string[];
  then: string[];
  /** 守る決まりの id。 */
  keeps: string[];
  /** 一部の場所だけに当てはまる時の、その場所の id。 */
  only: string[];
  /** AI が足して、人が触っていない。 */
  deep: boolean;
}
export interface Handover {
  requirements: Item[];
  looks: Item[];
  decisions: Item[];
  goneDecisions: Item[];
  corners: string[];
  later: { done: boolean; text: string }[];
  agreement?: { words: string; mark: string };
}
/** 読めた中身と、読めなかった所。 */
export interface Read<T> {
  value: T;
  errors: string[];
}

const squash = (s: string) => s.normalize("NFKC").replace(/\s+/g, "");
/** 引用と発言を比べる時の形。空白とかぎかっこの種類は問わない。 */
export const plain = (s: string) => squash(s).replace(/『/g, "「").replace(/』/g, "」");

/** `[人] 文。 「言葉」 → id`、`[人] 文。 「言葉」 （理由: 「言葉」） → id`、`[AI] 文。 （理由: …） → id` */
export function parseItem(line: string): Item | string {
  const m = /^\[(人|AI)\]\s*(.*)$/.exec(line);
  if (!m) return "[人] か [AI] で始めてください";
  const by = m[1] as Item["by"];
  let rest = m[2]!.trim();
  const arrow = /\s*→\s*([^→「」]+)$/.exec(rest);
  if (arrow) rest = rest.slice(0, arrow.index).trim();
  const why = by === "人" ? /\s*[（(]理由[:：]\s*「([^「」]+)」\s*[）)]$/.exec(rest) : null;
  if (why) rest = rest.slice(0, why.index).trim();
  else if (by === "人" && /」\s*[（(]理由[:：].*[）)]$/.test(rest))
    return "[人] の理由も、本人の言葉を「」で書いてください（言っていなければ書かない。中のかぎかっこは『』）";
  const tail = by === "人" ? /\s*「([^「」]*)」$/.exec(rest) : /\s*[（(]理由[:：]\s*(.+)[）)]$/.exec(rest);
  if (!tail) return by === "人" ? "最後に本人の言葉を「」で書いてください（中のかぎかっこは『』）" : "最後に（理由: …）を書いてください";
  const text = rest.slice(0, tail.index).trim();
  if (text === "" || tail[1]!.trim() === "") return "決めたことと、言葉や理由の両方が要ります";
  const to = arrow && /^(.+?)\s*(?:[（(](.+)[）)])?$/.exec(arrow[1]!.trim());
  return {
    by,
    text,
    because: tail[1]!.trim(),
    ...(why ? { why: why[1]!.trim() } : {}),
    ...(to ? { to: to[1]! } : {}),
    ...(to?.[2] ? { over: to[2].split(/[,、\s]+/).filter(Boolean) } : {}),
  };
}

/** `## 見出し` ごとの箇条書き。 */
function sections(text: string) {
  const found = new Map<string, string[]>();
  const stray: string[] = [];
  let now: string[] | undefined;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line === "") continue;
    if (line.startsWith("## ")) {
      const name = line.slice(3).trim();
      now = found.get(name) ?? [];
      found.set(name, now);
    } else if (now && line.startsWith("- ")) now.push(line.slice(2).trim());
    else stray.push(line);
  }
  return { found, stray };
}

export const titleOf = (text: string) => /^#[ \t]+(\S.*)$/m.exec(text)?.[1]?.trim() ?? "";

export function parseEpic(text: string): Read<Epic> {
  const errors: string[] = [];
  const title = titleOf(text);
  if (!title) errors.push("1行目に「# 題名」が要ります");
  const field = (name: string) => new RegExp(`^- ${name}[:：]\\s*(.*)$`, "m").exec(text)?.[1]?.trim();
  const at = /^([A-Za-z0-9][A-Za-z0-9-]*)(?:\s+(\S+))?$/.exec(field("ケース") ?? "");
  if (!at) errors.push("「- ケース: <番号>」が要ります（手元のファイルでなければ、後ろに住所）");
  const met = field("解決");
  if (met !== undefined && met !== "まだ") errors.push("「- 解決:」は、このエピックを入れてもケースが解決しない時に「まだ」と書きます。解決するなら、行ごと消してください");
  const model = field("モデル");
  if (model !== "かかる" && model !== "かからない")
    errors.push("「- モデル: かかる」か「- モデル: かからない」が要ります");
  const touch = field("プロトタイプ");
  if (touch !== undefined && touch !== "作る" && touch !== "作らない") errors.push("「- プロトタイプ:」は「作る」か「作らない」です");
  const { found } = sections(text);
  const items = (name: string) => readItems(name, found.get(name) ?? [], errors);
  const does = items("すること");
  if (does.length === 0) errors.push("「## すること」に一つ以上要ります");
  return {
    value: {
      title,
      case: at?.[1] ?? "",
      ...(at?.[2] ? { caseUrl: at[2] } : {}),
      solves: met !== "まだ",
      projects: (field("対象") ?? "").split(/[,、\s]+/).filter(Boolean),
      model: model !== "かからない",
      prototype: touch !== "作らない",
      does,
      doesNot: items("しないこと"),
    },
    errors,
  };
}

function readItems(name: string, lines: string[], errors: string[]): Item[] {
  return lines.flatMap((l) => {
    const item = parseItem(l);
    if (typeof item !== "string") return [item];
    errors.push(`${name}「${l}」: ${item}`);
    return [];
  });
}

const HEADINGS = ["要件", "見せ方", "決めたこと", "なくなる決定", "深掘り", "後で直すこと", "合意"];

export function parseHandover(text: string): Read<Handover> {
  const errors: string[] = [];
  if (!titleOf(text)) errors.push("1行目に「# 題名」が要ります");
  const { found, stray } = sections(text);
  for (const name of found.keys()) if (!HEADINGS.includes(name)) errors.push(`知らない見出しがあります: ## ${name}（使えるのは ${HEADINGS.join("、")}）`);
  const said = stray.find((l) => l.startsWith("「"));
  for (const l of stray) if (l !== said && !l.startsWith("# ")) errors.push(`「- 」で始まらない行があります: ${l}`);
  const items = (name: string) => readItems(name, found.get(name) ?? [], errors);
  const agreed = said === undefined ? undefined : /^「(.+)」\s*#([0-9a-f]{8})$/.exec(said);
  if (said !== undefined && !agreed) errors.push("合意は「本人の言葉」 #<印> の形です。手で書かず、道具で書いてください");
  return {
    value: {
      requirements: items("要件"),
      looks: items("見せ方"),
      decisions: items("決めたこと"),
      goneDecisions: items("なくなる決定"),
      corners: found.get("深掘り") ?? [],
      later: (found.get("後で直すこと") ?? []).map((l) => {
        const m = /^\[([ x])\]\s*(.*)$/.exec(l);
        if (!m) errors.push(`後で直すこと「${l}」: [ ] か [x] で始めてください`);
        return { done: m?.[1] === "x", text: m?.[2] ?? l };
      }),
      ...(agreed ? { agreement: { words: agreed[1]!, mark: agreed[2]! } } : {}),
    },
    errors,
  };
}

/** 人に見せる形。 */
export const linesOf = (s: Scenario) => [
  ...s.given.map((x, i) => `${i ? "かつ" : "前提"} ${x}`),
  ...s.when.map((x, i) => `${i ? "かつ" : "もし"} ${x}`),
  ...s.then.map((x, i) => `${i ? "かつ" : "ならば"} ${x}`),
];
export const textOf = (s: Scenario) => [s.title, ...linesOf(s)].map(squash).join("\n");

export interface Move {
  id: string;
  was?: Scenario;
  is?: Scenario;
}
/** 前と今で、文の違うシナリオ。守る決まりや場所の付け替えは数えない。 */
export function movesOf(was: Scenario[], now: Scenario[]): Move[] {
  return [...new Set([...was, ...now].map((s) => s.id))].sort().flatMap((id) => {
    const a = was.find((s) => s.id === id);
    const b = now.find((s) => s.id === id);
    return a && b && textOf(a) === textOf(b) && a.deep === b.deep ? [] : [{ id, ...(a ? { was: a } : {}), ...(b ? { is: b } : {}) }];
  });
}
/** 人に触ってもらう変更か。AI だけが足したシナリオを、AI が直したり消したりするのは違う。 */
export const isTouched = (m: Move) => (m.is ? !m.is.deep : false) || (m.was ? !m.was.deep : false);

/** 触って合意した中身の印。引用や理由、`→`、守る決まりは、直しても見えるものが変わらないので入れない。 */
export function markOf(h: Handover, moves: Move[]): string {
  const lines = [
    ...h.requirements.map((i) => i.text),
    ...h.looks.map((i) => i.text),
    ...moves.filter(isTouched).map((m) => (m.is && !m.is.deep ? textOf(m.is) : `- ${m.id}`)),
  ];
  return createHash("sha256").update(lines.map(squash).join("\n")).digest("hex").slice(0, 8);
}

/** 合意の行を書く。前の合意は置き換える。 */
export function withAgreement(text: string, words: string, mark: string): string {
  return `${withoutAgreement(text)}\n\n## 合意\n\n「${words.replace(/「/g, "『").replace(/」/g, "』")}」 #${mark}\n`;
}
export const withoutAgreement = (text: string) => text.replace(/^## 合意[ \t]*\n(\s*「.*\n?)?/m, "").trimEnd();

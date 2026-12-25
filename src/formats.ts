/** Cupola と Bessemer の共通フォーマット（shared/README.md）を読む。ほかのファイルには頼らない。 */
import { createHash } from "node:crypto";
import { AstBuilder, GherkinClassicTokenMatcher, Parser } from "@cucumber/gherkin";
import { IdGenerator, type Scenario as GherkinScenario } from "@cucumber/messages";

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
  case: number;
  projects: string[];
  model: boolean;
  does: Item[];
  doesNot: Item[];
}
export interface Scenario {
  name: string;
  tags: string[];
  steps: string[];
  /** 一回に流れるステップの数（背景を含む）。 */
  count: number;
  /** ファイルの中の行（1 から、両端を含む）。タグの行から次のシナリオの手前まで。 */
  lines: [number, number];
}
export interface Feature {
  name: string;
  description: string;
  scenarios: Scenario[];
}
export interface Handover {
  requirements: Item[];
  looks: Item[];
  decisions: Item[];
  goneDecisions: Item[];
  goneScenarios: string[];
  corners: string[];
  later: { done: boolean; text: string }[];
  agreement?: { words: string; mark: string };
  scenarios: Scenario[];
}
/** 読めた中身と、読めなかった所。 */
export interface Read<T> {
  value: T;
  errors: string[];
}

export const DEEP = "深掘り";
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

/** 見出しごとの箇条書き。`heading` は見出しなら名前を返す。 */
function sections(text: string, heading: (line: string) => [string, string] | undefined) {
  const found = new Map<string, string[]>();
  const stray: string[] = [];
  let now: string[] | undefined;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line === "") continue;
    const h = heading(line);
    if (h) {
      now = found.get(h[0]) ?? [];
      found.set(h[0], now);
      if (h[1]) now.push(h[1]);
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
  const number = Number(field("ケース"));
  if (!Number.isInteger(number) || number < 1) errors.push("「- ケース: <番号>」が要ります");
  const model = field("モデル");
  if (model !== "かかる" && model !== "かからない")
    errors.push("「- モデル: かかる」か「- モデル: かからない」が要ります");
  const { found } = sections(text, (l) => (l.startsWith("## ") ? [l.slice(3).trim(), ""] : undefined));
  const items = (name: string) => readItems(name, found.get(name) ?? [], errors);
  const does = items("すること");
  if (does.length === 0) errors.push("「## すること」に一つ以上要ります");
  return {
    value: {
      title,
      case: number,
      projects: (field("対象") ?? "").split(/[,、\s]+/).filter(Boolean),
      model: model !== "かからない",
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

/** Gherkin を読む。文法の間違いは例外になる。 */
export function parseFeature(text: string): Feature {
  const parser = new Parser(new AstBuilder(IdGenerator.incrementing()), new GherkinClassicTokenMatcher());
  const { feature, comments } = parser.parse(text);
  if (!feature) return { name: "", description: "", scenarios: [] };
  const all: [GherkinScenario, string[]][] = [];
  const starts: number[] = [];
  const see = (s: GherkinScenario | undefined, tags: string[]) => {
    if (!s) return;
    all.push([s, tags]);
    starts.push(Math.min(s.location.line, ...s.tags.map((t) => t.location.line)));
  };
  for (const c of feature.children) {
    if (c.background) starts.push(c.background.location.line);
    see(c.scenario, []);
    if (c.rule) {
      starts.push(Math.min(c.rule.location.line, ...c.rule.tags.map((t) => t.location.line)));
      for (const d of c.rule.children) see(d.scenario, c.rule.tags.map((t) => t.name.slice(1)));
    }
  }
  const last = text.split("\n").length;
  const background = feature.children.reduce((n, c) => n + (c.background?.steps.length ?? 0), 0);
  const above = [...feature.tags.map((t) => t.name.slice(1))];
  return {
    name: feature.name,
    description: feature.description,
    scenarios: all.map(([s, tags]) => {
      const start = Math.min(s.location.line, ...s.tags.map((t) => t.location.line));
      const next = Math.min(last + 1, ...starts.filter((l) => l > start));
      // すぐ上のコメントは、次のシナリオのもの。
      let end = next - 1;
      while (comments.some((c) => c.location.line === end)) end--;
      return {
        name: s.name,
        tags: [...above, ...tags, ...s.tags.map((t) => t.name.slice(1))],
        steps: [
          ...s.steps.flatMap((p) => [
            `${p.keyword.trim()} ${p.text}`,
            ...(p.docString ? [p.docString.content] : []),
            ...(p.dataTable?.rows.map((r) => r.cells.map((x) => x.value).join("|")) ?? []),
          ]),
          ...s.examples.flatMap((e) =>
            [e.tableHeader, ...e.tableBody].map((r) => `例 ${r?.cells.map((x) => x.value).join("|")}`),
          ),
        ],
        count: background + s.steps.length,
        lines: [start, end],
      };
    }),
  };
}

const HEADINGS = ["要件", "見せ方", "決めたこと", "なくなる決定", "なくなるシナリオ", "深掘り", "後で直すこと", "合意"];

export function parseHandover(text: string): Read<Handover> {
  const errors: string[] = [];
  let feature: Feature = { name: "", description: "", scenarios: [] };
  if (!/^#\s*language:\s*ja\s*$/m.test(text)) errors.push("先頭に「# language: ja」が要ります");
  try {
    feature = parseFeature(text);
  } catch (e) {
    errors.push(`Gherkin として読めません: ${e instanceof Error ? e.message.split("\n").slice(0, 3).join(" ") : e}`);
  }
  const { found, stray } = sections(feature.description, (l) => {
    const m = /^([^\s:：「」\-]+)[:：]\s*(.*)$/.exec(l);
    return m && HEADINGS.includes(m[1]!) ? [m[1]!, m[2]!] : undefined;
  });
  for (const l of stray) errors.push(`どの見出しの項目でもない行があります: ${l}`);
  const items = (name: string) => readItems(name, found.get(name) ?? [], errors);
  const names = feature.scenarios.map((s) => s.name);
  for (const n of new Set(names.filter((n, i) => names.indexOf(n) !== i)))
    errors.push(`同じ名前のシナリオが二つあります: ${n}`);
  for (const s of feature.scenarios) if (s.steps.length === 0) errors.push(`シナリオ「${s.name}」にステップがありません`);
  const said = found.get("合意")?.[0];
  const agreed = said === undefined ? undefined : /^「(.+)」\s*#([0-9a-f]{8})$/.exec(said);
  if (said !== undefined && !agreed) errors.push("合意は「本人の言葉」 #<印> の形です。手で書かず、道具で書いてください");
  return {
    value: {
      requirements: items("要件"),
      looks: items("見せ方"),
      decisions: items("決めたこと"),
      goneDecisions: items("なくなる決定"),
      goneScenarios: found.get("なくなるシナリオ") ?? [],
      corners: found.get("深掘り") ?? [],
      later: (found.get("後で直すこと") ?? []).map((l) => {
        const m = /^\[([ x])\]\s*(.*)$/.exec(l);
        if (!m) errors.push(`後で直すこと「${l}」: [ ] か [x] で始めてください`);
        return { done: m?.[1] === "x", text: m?.[2] ?? l };
      }),
      ...(agreed ? { agreement: { words: agreed[1]!, mark: agreed[2]! } } : {}),
      scenarios: feature.scenarios,
    },
    errors,
  };
}

export const sameSteps = (a: Scenario, b: Scenario) => squash(a.steps.join("\n")) === squash(b.steps.join("\n"));

/** 触って合意した中身の印。引用や理由、`→` は、直しても見えるものが変わらないので入れない。 */
export function markOf(h: Handover): string {
  const lines = [
    ...h.requirements.map((i) => i.text),
    ...h.looks.map((i) => i.text),
    ...h.scenarios.filter((s) => !s.tags.includes(DEEP)).flatMap((s) => [s.name, ...s.steps]),
  ];
  return createHash("sha256").update(lines.map(squash).join("\n")).digest("hex").slice(0, 8);
}

/** 合意の行を書く。前の合意は置き換える。 */
export function withAgreement(text: string, words: string, mark: string): string {
  const line = `  合意: 「${words.replace(/「/g, "『").replace(/」/g, "』")}」 #${mark}`;
  const lines = text.split("\n").filter((l) => !/^\s*合意[:：]/.test(l));
  const first = lines.findIndex((l) => /^\s*(@|シナリオ|背景|ルール|テンプレ)/.test(l));
  const at = first < 0 ? lines.length : first;
  const head = lines.slice(0, at);
  while (head.at(-1)?.trim() === "") head.pop();
  return [...head, "", line, "", ...lines.slice(at)].join("\n");
}

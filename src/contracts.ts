/**
 * モデル（AEL の Component）の間の約束を突き合わせる。コードもテストも見ない。
 * 同じプロジェクトの中でも、プロジェクトをまたいでも、同じに見る。
 * AEL は、相手のいない約束を止めず、ほかのリポジトリも見ないので、ここで見つける。
 */
import type { Model } from "./ael.ts";
import { isIn } from "./tests.ts";
import type { Project } from "./tower.ts";

interface Part {
  project: Project;
  now: Model;
}
/** 約束の片方の端。 */
interface End {
  part: Part;
  model: string;
}
const nameOf = (e: End) => `${e.part.project.name} の ${e.model}`;

/** AEL の id にはハイフンが使えない。 */
const plain = (name: string) => name.replaceAll("-", "_");

/**
 * `all` は監視塔の全部、`mine` は今変えられるもの。`ids` の約束だけを見る。止めるほどでないものは `tell` に入れる。
 * 監視塔の外の相手は、AEL の `external` の Component が implements か consumes と書いていれば、いるものとして扱う。
 */
export function contractGaps(all: Part[], mine: Part[], ids: Set<string>, tell: string[]): string[] {
  const of = (p: Part, id: string) => p.now.contracts.find((c) => c.id === id);
  const endsOf = (id: string, role: "gives" | "uses"): End[] => all.flatMap((part) => (of(part, id)?.[role] ?? []).map((model) => ({ part, model })));
  // 監視塔の中の相手は、external で書いてあっても、そのモデルを見る。`by` の付いたプロジェクトは、約束を書けないので外と同じ。
  const ours = new Set(all.filter((p) => !p.project.by).flatMap((p) => [p.project.name, ...p.now.models]).map(plain));
  for (const p of all) if (p.project.by) ours.delete(plain(p.project.name));
  const abroad = (id: string, role: "gives" | "uses") => all.some((p) => of(p, id)?.outside[role].some((c) => !ours.has(plain(c))));
  const idle = [...new Set(all.flatMap((p) => p.now.contracts.map((c) => c.id)))].flatMap((id) => (endsOf(id, "uses").length || abroad(id, "uses") ? [] : endsOf(id, "gives").map((end) => ({ id, end }))));

  return [...ids].sort().flatMap((id) => {
    const has = all.filter((p) => of(p, id));
    const [gives, uses] = [endsOf(id, "gives"), endsOf(id, "uses")];
    const gaps: string[] = [];
    const full = (p: Part) => [of(p, id)!.text, ...of(p, id)!.rules.map((r) => `${r}\n${p.now.rules.find((x) => x.id === r)?.text}`)].join("\n\n");
    const odd = has.find((p) => full(p) !== full(has[0]!));
    if (odd) gaps.push(`約束 ${id} の中身（文か、守る決まり）が ${has[0]!.project.name} と ${odd.project.name} で違います。同じ約束なら同じ文に、違う約束なら id を分けてください`);
    if (uses.length && !gives.length && !abroad(id, "gives")) {
      const near = idle.filter((l) => !uses.some((u) => nameOf(u) === nameOf(l.end)));
      gaps.push(
        `約束 ${id} を ${uses.map(nameOf).join("、")} が使っていますが、受け持つモデルがありません${near.length ? `（使う所の無い約束: ${near.map((l) => `${nameOf(l.end)} の ${l.id}`).join("、")}）` : ""}。受け持つ Component に、同じ id で implements を書いてください。監視塔の外の相手なら、external = True の Component に implements を書いてください（id は、監視塔のプロジェクトやモデルと違う名前に）`,
      );
    }
    for (const l of idle) if (l.id === id) tell.push(`約束 ${id} を ${nameOf(l.end)} が受け持っていますが、使う所がありません。外に公開しているなら、external = True の Component に consumes を書くと、出なくなります`);
    for (const p of has) {
      const c = of(p, id)!;
      if (c.gives.length + c.uses.length + c.outside.gives.length + c.outside.uses.length === 0) tell.push(`約束 ${id} が ${p.project.name} にありますが、受け持つのか使うのかが書いてありません（Component の implements か consumes）`);
    }
    if (!gives.length || gives.length + uses.length < 2) return gaps;
    if (has.every((p) => of(p, id)!.rules.length === 0)) tell.push(`約束 ${id} に守る決まり（preserves）が無いので、渡すものの中身は確かめていません`);
    // 約束を守っているかは、両方のモデルの中で、いつものシナリオとテストが見る。
    const ends = new Map([...gives, ...uses].filter((e) => mine.includes(e.part) && !e.part.project.by).map((e) => [nameOf(e), e]));
    for (const [name, { part, model }] of ends)
      for (const r of of(part, id)!.rules) {
        const places = part.now.places.filter((p) => p.of.includes(model) && p.rules.includes(r));
        if (!places.length) gaps.push(`約束 ${id} の決まり ${r} を使う場所が ${name} にありません（Operation の satisfies か preserves）`);
        else if (!part.now.scenarios.some((s) => s.keeps.includes(r) && places.some((p) => isIn(s, p))) && !part.now.rules.some((x) => x.id === r && x.covered)) gaps.push(`約束 ${id} の決まり ${r} を確かめるシナリオが ${name} にありません（シナリオの keeps。only で絞ったなら、その場所も）`);
      }
    return gaps;
  });
}

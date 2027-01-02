/**
 * プロジェクトの間の約束を、モデルどうしで突き合わせる。コードもテストも見ない。
 * AEL は一つのリポジトリの中しか見ないので、相手のいない約束と、文の違う約束は、ここで見つける。
 */
import type { Model } from "./ael.ts";
import type { Project } from "./tower.ts";

interface Part {
  project: Project;
  now: Model;
}
const names = (ps: Part[]) => ps.map((p) => p.project.name).join("、");

/** AEL の id にはハイフンが使えない。 */
const plain = (name: string) => name.replaceAll("-", "_");

/**
 * `all` は監視塔の全部、`mine` は今変えられるもの。`ids` の約束だけを見る。止めるほどでないものは `tell` に入れる。
 * 監視塔の外の相手は、AEL の `external` の Component が implements か consumes と書いていれば、いるものとして扱う。
 */
export function contractGaps(all: Part[], mine: Part[], ids: Set<string>, tell: string[]): string[] {
  if (all.length < 2) return [];
  const of = (p: Part, id: string) => p.now.contracts.find((c) => c.id === id);
  // 監視塔のプロジェクトは、external で書いてあっても、そのモデルを見る。`by` の付いたものは、モデルに約束を書けないので外と同じ。
  const ours = new Set(all.filter((p) => !p.project.by).map((p) => plain(p.project.name)));
  const some = (id: string, role: "gives" | "uses") => all.some((p) => of(p, id)?.[role] || of(p, id)?.outside[role].some((c) => !ours.has(plain(c))));
  const idle = all.flatMap((p) => p.now.contracts.filter((c) => c.gives && !some(c.id, "uses")).map((c) => ({ id: c.id, name: p.project.name })));
  return [...ids].sort().flatMap((id) => {
    const has = all.filter((p) => of(p, id));
    const uses = has.filter((p) => of(p, id)!.uses);
    const both = has.filter((p) => of(p, id)!.uses || of(p, id)!.gives);
    const gaps: string[] = [];
    const full = (p: Part) => [of(p, id)!.text, ...of(p, id)!.rules.map((r) => `${r}\n${p.now.rules.find((x) => x.id === r)?.text}`)].join("\n\n");
    const odd = has.find((p) => full(p) !== full(has[0]!));
    if (odd) gaps.push(`約束 ${id} の中身（文か、守る決まり）が ${has[0]!.project.name} と ${odd.project.name} で違います。同じ約束なら同じ文に、違う約束なら id を分けてください`);
    if (uses.length && !some(id, "gives")) {
      const near = idle.filter((l) => !uses.some((p) => p.project.name === l.name));
      gaps.push(
        `約束 ${id} を ${names(uses)} が使っていますが、受け持つ所がありません${near.length ? `（使う所の無い約束: ${near.map((l) => `${l.name} の ${l.id}`).join("、")}）` : ""}。受け持つプロジェクトの Component に、同じ id で implements を書いてください。監視塔の外の相手なら、external = True の Component に implements を書いてください`,
      );
    }
    for (const l of idle) if (l.id === id) tell.push(`約束 ${id} を ${l.name} が受け持っていますが、使う所がありません。外に公開しているなら、external = True の Component に consumes を書くと、出なくなります`);
    for (const p of has) {
      const c = of(p, id)!;
      if (!c.gives && !c.uses && c.outside.gives.length + c.outside.uses.length === 0) tell.push(`約束 ${id} が ${p.project.name} にありますが、受け持つのか使うのかが書いてありません（Component の implements か consumes）`);
    }
    if (both.length < 2 || both.length === uses.length || uses.length === 0) return gaps;
    if (both.every((p) => of(p, id)!.rules.length === 0)) tell.push(`約束 ${id} に守る決まり（preserves）が無いので、渡すものの中身は確かめていません`);
    // 約束を守っているかは、両方のプロジェクトの中で、いつものシナリオとテストが見る。
    for (const p of both.filter((p) => mine.includes(p) && !p.project.by))
      for (const r of of(p, id)!.rules) {
        if (!p.now.places.some((x) => x.rules.includes(r))) gaps.push(`約束 ${id} の決まり ${r} を使う場所が ${p.project.name} にありません（Operation の satisfies か preserves）`);
        else if (!p.now.scenarios.some((x) => x.keeps.includes(r)) && !p.now.rules.some((x) => x.id === r && x.covered)) gaps.push(`約束 ${id} の決まり ${r} を確かめるシナリオが ${p.project.name} にありません（シナリオの keeps）`);
      }
    return gaps;
  });
}

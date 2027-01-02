/** モデル（AEL の Component）の間の約束を見る。コードもテストも見ない。AEL は、相手のいない約束を止めないので、ここで見つける。 */
import type { Model } from "./ael.ts";
import { isIn } from "./tests.ts";

/** 監視塔の外の相手は、`external` の Component が implements か consumes と書いていれば、いるものとして扱う。止めるほどでないものは `tell` に入れる。 */
export function contractGaps(m: Model, tell: string[]): string[] {
  const gaps: string[] = [];
  const idle = m.contracts.filter((c) => c.gives.length && !c.uses.length && !c.outside.uses.length);
  for (const c of m.contracts) {
    const { id, gives, uses, outside } = c;
    if (uses.length && !gives.length && !outside.gives.length) {
      const near = idle.map((l) => `${l.gives.join("、")} の ${l.id}`).join("、");
      gaps.push(`約束 ${id} を ${uses.join("、")} が使っていますが、受け持つモデルがありません${near ? `（使う所の無い約束: ${near}）` : ""}。受け持つ Component に implements を書いてください。監視塔の外の相手なら、external = True の Component に implements を書いてください`);
    }
    if (idle.includes(c)) tell.push(`約束 ${id} を ${gives.join("、")} が受け持っていますが、使う所がありません。外に公開しているなら、external = True の Component に consumes を書くと、出なくなります`);
    if (gives.length + uses.length + outside.gives.length + outside.uses.length === 0) tell.push(`約束 ${id} を、受け持つモデルも使うモデルも書いてありません（Component の implements か consumes）`);
    if (gives.length + uses.length > 1 && c.rules.length === 0) tell.push(`約束 ${id} に守る決まり（preserves）が無いので、渡すものの中身は確かめていません`);
    // 約束を守っているかは、それぞれのモデルの中で、いつものシナリオとテストが見る。
    for (const model of new Set(gives.length && gives.length + uses.length > 1 ? [...gives, ...uses] : [])) {
      if (gives.includes(model) && !m.doers.includes(model)) continue;
      const places = m.places.filter((p) => p.of.includes(model));
      for (const r of c.rules) {
        const here = places.filter((p) => p.rules.includes(r));
        if (!here.length) gaps.push(`約束 ${id} の決まり ${r} を使う場所が ${model} にありません（Operation の satisfies か preserves）`);
        else if (!m.scenarios.some((s) => s.keeps.includes(r) && here.some((p) => isIn(s, p))) && !m.rules.some((x) => x.id === r && x.covered)) gaps.push(`約束 ${id} の決まり ${r} を、${model} の場所で確かめるシナリオがありません（シナリオの keeps。only で絞ったなら、その場所も）`);
      }
    }
  }
  // ほかのモデルの決まりは、約束を通してだけ使う。
  const loose = new Map<string, Set<string>>();
  for (const p of m.places)
    for (const r of p.rules) {
      const by = m.contracts.filter((c) => c.rules.includes(r));
      if (by.some((c) => [...c.gives, ...c.uses].some((x) => p.of.includes(x)))) continue;
      const owner = m.rules.find((x) => x.id === r)?.owner;
      if (!by.length && (!owner || !p.owner || owner === p.owner)) continue;
      const what = by.length ? `約束 ${by[0]!.id} の決まりを使っていますが、${p.of[0]} の Component に、implements（受け持つ）も consumes（使う）もありません` : `ほかのモデル（${owner}）の中の決まり ${r} を使っています。共有する決まりなら、Interface の preserves に入れ、${p.of[0]} の Component に consumes を書いてください`;
      loose.set(what, (loose.get(what) ?? new Set()).add(p.id));
    }
  return [...gaps, ...[...loose].map(([what, places]) => `場所 ${[...places].join("、")} が、${what}`)];
}

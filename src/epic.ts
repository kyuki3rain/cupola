/** エピックがどの段にいて、何が足りないかを、ファイルと git から毎回計算する。どこにも覚えない。 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { checkModel, codeOf, type Decision, EMPTY, homeOfFile, labelOf, type Model, MODELS, readModel, readModelAt, sliceOf, type Viewed, viewOf } from "./ael.ts";
import { isIn } from "./desks.ts";
import { type Epic, type Handover, isTouched, type Item, markOf, type Move, movesOf, parseEpic, parseHandover, plain, textOf } from "./formats.ts";
import { git, gitOk, run, Stop } from "./run.ts";
import { contractGaps } from "./contracts.ts";
import { proofGaps, proofTells, stillBroken } from "./proof.ts";
import { dutiesIn, dutiesOf, lastRun } from "./tests.ts";
import { branchOf, forkOf, homeOf, isOpen, isOurs, isSub, notOurs, openTower, placeOf, prefixOf, type Project, seenAt, type Tower, treeOf } from "./tower.ts";
import { isDoc, isImport, isTest, looseOf } from "./where.ts";
import { saidIn, wordsOf } from "./words.ts";

export const STAGES = ["触る", "組み込む", "深掘りする", "作り直す", "仕上げる"] as const;
export type Stage = (typeof STAGES)[number];

/** 一つのプロジェクトと、そこから見たモデル。 */
export interface Seen extends Viewed {
  project: Project;
  now: Model;
}
/** エピックの中の、一つのプロジェクト。 */
export interface Side extends Seen {
  fork: string;
  before: Model;
}
/** そのチェックアウトの、プロジェクトの全部。 */
export function seenIn(t: Tower, tree: string, m: Model): Seen[] {
  const seats = t.projects.map((project) => ({ project, dir: seenAt(t, tree, project), prefix: prefixOf(t, project) }));
  // コードが全部このリポジトリにあれば、AEL はそのまま読める。
  const view = t.projects.every((p) => isOurs(t, p)) ? () => tree : viewOf(tree, seats);
  return seats.map((s) => ({ ...s, view, now: sliceOf(m, s, seats) }));
}
/** コードとテストへのつなぎの間違い。AEL は submodule の中を見ないので、その分は並べて見る。ほかは Quintael が言う。 */
export const linkGaps = (t: Tower, seen: Seen[]): string[] => (t.projects.every((p) => isOurs(t, p)) ? [] : checkModel(seen[0]!.view));
export interface Look {
  name: string;
  tree: string;
  /** エピックのワークツリーから読んだ監視塔。 */
  tower: Tower;
  epic: Epic;
  handover?: Handover;
  /** 監視塔の、全部のモデル。 */
  now: Model;
  before: Model;
  sides: Side[];
  /** このエピックで足した、変えた、消したシナリオ。 */
  moves: Move[];
  stage: Stage;
  /** 先へ進む前に直すこと。 */
  todo: string[];
  /** 人に一行で知らせること。 */
  tell: string[];
  /** 人の言葉の引用を確かめられたか。 */
  heard: boolean;
}

export const epicFile = (tree: string, name: string, file: string) => join(tree, ".cupola/epics", name, file);

export function look(t: Tower, name: string): Look {
  const tree = treeOf(t, name, "epic");
  const tower = openTower(tree);
  const words = wordsOf(t);
  const todo: string[] = [];
  const tell: string[] = [];

  const doc = epicFile(tree, name, "epic.md");
  if (!existsSync(doc)) throw new Stop(`${name} の epic.md がありません。cupola epic ${name} でもう一度開いてください`);
  const epic = parseEpic(readFileSync(doc, "utf8"));
  const file = epicFile(tree, name, "handover.md");
  const handover = existsSync(file) ? parseHandover(readFileSync(file, "utf8")) : undefined;
  const h = handover?.value;
  const wrong = [...epic.errors.map((e) => `epic.md: ${e}`), ...(handover?.errors ?? []).map((e) => `handover.md: ${e}`)];
  if (epic.value.case && !epic.value.caseUrl && !existsSync(join(tree, `.cupola/cases/${epic.value.case}.md`)))
    wrong.push(`ケース ${epic.value.case} がありません（.cupola/cases/${epic.value.case}.md）`);

  // 人の決定は、本人の発言に遡れる時だけ。
  const quoted = [
    ...epic.value.does,
    ...epic.value.doesNot,
    ...(h ? [...h.requirements, ...h.looks, ...h.decisions, ...h.goneDecisions] : []),
  ].filter((i) => i.by === "人");
  if (words.length === 0) tell.push("この端末には人の発言の記録が無いので、[人] の引用は確かめていません");
  else
    for (const i of quoted) {
      if (!saidIn(words, i.because))
        wrong.push(`[人]「${i.text}」の引用「${i.because}」が、人の発言に見つかりません。本人の言葉でなければ [AI] にしてください`);
      if (i.why && !saidIn(words, i.why))
        wrong.push(`[人]「${i.text}」の理由「${i.why}」が、人の発言に見つかりません。本人が言っていなければ、理由は書かないでください`);
    }

  // プロジェクトの設定は、エピックの中で足したものが先。
  const t2 = { ...t, projects: tower.projects };
  const projects = projectsOf(t2, tree, epic.value, wrong);
  const load = (from: () => Model, or: (why: string) => string): Model => {
    try {
      return from();
    } catch (e) {
      if (!(e instanceof Stop)) throw e;
      wrong.push(or(e.message));
      return EMPTY;
    }
  };
  const now = load(() => readModel(tree), (why) => why);
  const before = load(() => readModelAt(tree, forkOf(tree, t.base)), (why) => `エピックを始める前のモデルが読めないので、人の決定が変わっていないかを確かめられません。${t.base} で直し、エピックに取り込んでください\n${why}`);
  const seen = seenIn(t2, tree, now);
  const sides = seen.filter((s) => projects.includes(s.project)).map((s): Side => ({ ...s, fork: forkOf(s.dir, s.project.base), before: sliceOf(before, s, seen) }));
  const moves = movesOf(before.scenarios, now.scenarios);
  const result = (stage: Stage, more: string[]): Look => ({
    name,
    tree,
    tower,
    epic: epic.value,
    ...(h ? { handover: h } : {}),
    now,
    before,
    sides,
    moves,
    stage,
    todo: [...todo, ...more],
    tell,
    heard: words.length > 0,
  });
  const broken = stillBroken(t, name);
  if (broken) return result("仕上げる", [broken]);
  const first: Stage = epic.value.prototype ? "触る" : "組み込む";
  if (wrong.length) return result(h?.agreement ? "組み込む" : first, wrong);

  if (epic.value.model) {
    tell.push(...staleScenarios(now, before, moves), ...staleRules(now, before, moves));
    const open = agreementGaps(h, moves, epic.value.prototype);
    if (open.length) return result(first, open);
    if (epic.value.prototype && words.length && !saidIn(words, h!.agreement!.words))
      return result("触る", [`合意の引用「${h!.agreement!.words}」が、人の発言に見つかりません`]);
    const woven = [
      ...scenarioGaps(now, moves),
      ...ruleGaps(now, before),
      ...placeGaps(now, seen, tell),
      ...elsewhere(now, before, moves, seen.filter((s) => !projects.includes(s.project))),
      ...newGaps(now, before, tell),
      ...decisionGaps(h!, now, before, tell),
    ];
    if (woven.length) return result("組み込む", woven);
    if (h!.corners.length === 0)
      return result("深掘りする", ["触らなかった場面（空、重なり、失敗など）を「深掘り」に書いてください"]);
  } else {
    if (moves.length || changedRules(now, before).length || changedDecisions(now, before).length || JSON.stringify(now.contracts) !== JSON.stringify(before.contracts))
      return result("組み込む", ["決まり、シナリオ、約束のどれかが変わっています。epic.md を「モデル: かかる」にして、合意から通してください"]);
    for (const s of sides) for (const l of touchedPlaces(s)) tell.push(l);
  }

  if (sides.every((s) => !codeChanged(s))) return result("作り直す", [epic.value.model ? "まだ実装の変更がありません（cupola build）" : "まだ変更がありません。このワークツリーで直接直してください"]);
  const built = [...sides.flatMap((s) => [...anchorGaps(s), ...testGaps(s), ...ownCheck(s)]), ...linkGaps(t2, seen)];
  const ran = lastRun(tower, name, sides);
  if (ran !== "通った") built.push(ran === "落ちた" ? "テストが落ちているか、流れていません（cupola test）" : "今の中身で cupola test を通してください");
  if (built.length) return result("作り直す", built);
  for (const s of sides) tell.push(...sizes(s), ...strays(s));
  tell.push(...proofTells(t, name, sides));
  return result("仕上げる", [
    ...proofGaps(t, name, sides),
    ...(h?.later ?? []).filter((l) => !l.done).map((l) => `後で直すこと: ${l.text}`),
    ...mergeGaps(name, reposOf(t2, tree, sides)),
  ]);
}

/** マージする時に動かすリポジトリ。 */
export interface Repo {
  home: string;
  at: string;
  base: string;
  /** PR の置き場所。 */
  pulls: string;
  /** 監視塔に submodule で置いたもの。 */
  sub?: boolean;
}
export const reposOf = (t: Tower, tree: string, sides: Side[]): Repo[] => [
  { home: t.root, at: tree, base: t.base, pulls: t.pulls },
  ...sides.filter((s) => !isOurs(t, s.project)).map((s) => ({ home: homeOf(t, s.project), at: s.dir, base: s.project.base, pulls: s.project.pulls ?? t.pulls, sub: isSub(t, s.project) })),
];

/** マージできない訳。人に聞く前に分かるように、仕上げの段で見る。もう入ったリポジトリは見ない。 */
function mergeGaps(name: string, repos: Repo[]): string[] {
  const dirty = (dir: string, ...more: string[]) => git(dir, "status", "--porcelain", "--ignore-submodules=all", ...more).split("\n").filter(Boolean).map((l) => l.slice(3));
  return repos.flatMap((r) => {
    const { home, at, base } = r;
    const mine = dirty(at);
    const gaps = mine.length ? [`エピックにコミットしていない変更があります（${at}）: ${mine.join("、")}`] : [];
    if (isIn(r, branchOf(name))) return gaps;
    const theirs = dirty(home, "--untracked-files=no");
    const loose = new Set(git(home, "ls-files", "--others", "--full-name").split("\n"));
    const hit = git(home, "diff", "--name-only", "--no-renames", "--diff-filter=A", `${base}...${branchOf(name)}`).split("\n").filter((f) => f && loose.has(f));
    const on = git(home, "branch", "--show-current");
    return [
      ...gaps,
      ...(gitOk(at, "merge-base", "--is-ancestor", base, "HEAD") ? [] : [`${base} が先へ進んでいます。${at} に ${base} をマージし、cupola test を通してください`]),
      ...(on === base || (r.sub && !on) ? [] : [`${home} が ${base} ではなく ${on || "枝の無い所"} にいます`]),
      ...(theirs.length ? [`${home} の ${base} に、コミットしていない変更があります。人のものなら、どうするかを聞いてください: ${theirs.join("、")}`] : []),
      ...(hit.length ? [`${home} に、git に入れていない同じ名前のファイルがあります。人のものなら、どうするかを聞いてください: ${hit.join("、")}`] : []),
    ];
  });
}

function projectsOf(t: Tower, tree: string, epic: Epic, wrong: string[]): Project[] {
  const names = epic.projects.length ? epic.projects : t.projects.length === 1 ? [t.projects[0]!.name] : [];
  if (names.length === 0) wrong.push("epic.md の「- 対象:」に、触るプロジェクトを書いてください");
  return names.flatMap((n) => {
    const p = t.projects.find((x) => x.name === n);
    if (!p) wrong.push(`対象の ${n} は .cupola/config.yaml にありません`);
    else if (p.by) wrong.push(notOurs(p));
    else if (!isOpen(t, tree, p)) wrong.push(`${n} のワークツリーがまだありません（cupola epic で同じエピックをもう一度開く）`);
    else return [p];
    return [];
  });
}

function agreementGaps(h: Handover | undefined, moves: Move[], prototype: boolean): string[] {
  if (!h) return [`${prototype ? "プロトタイプを触ってもらい、合意したこと" : "作るもの"}を handover.md と ${MODELS}/<モデル>/scenarios.k に書いてください`];
  if (h.requirements.length === 0) return ["「## 要件」がありません"];
  if (!moves.some(isTouched)) return [`人が触って確かめるシナリオがありません（${MODELS}/<モデル>/scenarios.k）`];
  // プロトタイプを作らない時の合意は、出来上がりを触った後の「いいね、入れて」で、マージと一緒に書く。
  if (!prototype) return [];
  if (!h.agreement) return ["人に触ってもらい、合意を cupola agree で書いてください"];
  if (h.agreement.mark !== markOf(h, moves))
    return ["合意の後で、要件、見せ方、シナリオのどれかが変わっています。変わった所をもう一度触ってもらってください"];
  return [];
}

/** 決まりと、確かめる場所につながっているか。 */
function scenarioGaps(now: Model, moves: Move[]): string[] {
  return moves.flatMap(({ id, is }) => {
    if (!is) return [];
    const s = now.scenarios.find((x) => x.id === id)!;
    if (s.keeps.length === 0) return [`シナリオ ${id} に、守る決まり（keeps）がありません`];
    return dutiesIn(now).some((d) => d.scenario.id === id) ? [] : [`シナリオ ${id} を確かめる場所がありません。その決まりを使う場所（Operation の satisfies か preserves）を書いてください`];
  });
}

/** 場所が、どのプロジェクトのコードか。一つのモデルは、一つのプロジェクトに収まる。 */
function placeGaps(now: Model, seen: Seen[], tell: string[]): string[] {
  if (seen.length < 2) return [];
  const gaps: string[] = [];
  const at = new Map<string, Set<string>>();
  for (const p of now.places.filter((p) => p.id.includes("::"))) {
    const homes = new Set(p.files.flatMap((f) => homeOfFile(f, seen)?.project.name ?? []));
    if (homes.size === 0) gaps.push(`場所 ${p.id} が、どのプロジェクトのものか分かりません。impl.Bind の code に、監視塔からの道でファイルを書いてください（これから作るファイルなら、今は隣のファイルを書き、作ったら直す）`);
    for (const h of homes) at.set(p.of.at(-1)!, (at.get(p.of.at(-1)!) ?? new Set()).add(h));
  }
  for (const [model, homes] of at) if (homes.size > 1) tell.push(`モデル ${model} の場所が、いくつものプロジェクトにあります（${[...homes].join("、")}）。プロジェクトごとにモデルを分け、約束でつないでください`);
  return gaps;
}

/** 確かめるテストの無いシナリオと、知らない場所を名前にしたつなぎ。 */
function testGaps(s: Side): string[] {
  const duties = dutiesOf([s]);
  const none = Map.groupBy(duties.filter((d) => d.tests.length === 0), (d) => d.place);
  const places = new Set(s.now.places.map((p) => p.id));
  return [
    ...(duties.length && !s.project.test ? [`${s.project.name} にテストのコマンドがありません（.cupola/config.yaml の test）`] : []),
    ...[...none].map(([place, ds]) => `場所 ${place} に、テストの無いシナリオがあります: ${ds.map((d) => d.scenario.id).join("、")}（impl.Bind の verified_by）`),
    ...s.now.scenarios.flatMap((x) => [
      ...x.tests.filter((t) => !places.has(t.place)).map((t) => `シナリオ ${x.id} のテスト ${labelOf(t)} の場所「${t.place}」がありません。3つ目に書けるのは ${[...places].join("、")}`),
      // 一つのテストが場所を回す形では、ある場所だけ抜けても、テストは通る。
      ...new Set(
        x.tests
          .filter((t) => !t.title && x.tests.some((o) => o.place !== t.place && labelOf(o) === labelOf(t)))
          .map((t) => `シナリオ ${x.id} で、同じテスト ${labelOf(t)} をいくつもの場所につないでいます。場所ごとに名前の付いたサブテストにし、「<場所> ← <サブテストの名前>」と書いてください。一度に両方の場所を通るテストなら、← の後にそのテストの名前`),
      ),
    ]),
  ];
}

const changedRules = (now: Model, before: Model) =>
  [
    ...now.rules.filter((r) => before.rules.find((o) => o.id === r.id)?.text !== r.text),
    ...before.rules.filter((o) => !now.rules.some((r) => r.id === o.id)),
  ].map((r) => r.id);

/** 決まりを変えたのに、変えていないシナリオ。今も正しいかは、読まないと分からない。 */
function staleScenarios(now: Model, before: Model, moves: Move[]): string[] {
  const changed = new Set(changedRules(now, before));
  const stale = new Map(now.scenarios.filter((s) => !moves.some((m) => m.id === s.id) && s.keeps.some((x) => changed.has(x))).map((s) => [s.id, s.title]));
  return [
    ...(stale.size ? [`決まりを変えましたが、変えていないシナリオがあります。今も正しいか読んでください: ${[...stale.values()].slice(0, 5).map((x) => `「${x}」`).join("")}${stale.size > 5 ? ` ほか ${stale.size - 5}（cupola scenarios）` : ""}`] : []),
    ...moves.filter((m) => m.was && !isTouched(m)).map((m) => `AI が足したシナリオを${m.is ? "変えました" : "消しました"}: ${m.was!.title}`),
  ];
}

/** シナリオの文を変えたのに、守る決まりの文が前のままのもの。決まりだけが古い値で残りやすい。 */
function staleRules(now: Model, before: Model, moves: Move[]): string[] {
  const kept = moves.filter((m) => m.was && (!m.is || textOf(m.is) !== textOf(m.was))).flatMap((m) => m.was!.keeps);
  const changed = new Set(changedRules(now, before));
  const old = [...new Set(kept)].filter((k) => !changed.has(k) && now.rules.some((r) => r.id === k));
  return old.length ? [`前からあるシナリオを変えましたが、守る決まりの文は前のままです（${old.join("、")}）。値や条件が食い違っていないか見てください`] : [];
}

function ruleGaps(now: Model, before: Model): string[] {
  const changed = new Set(changedRules(now, before));
  return now.rules.filter((r) => changed.has(r.id)).flatMap((r) => [
    ...(now.places.some((p) => p.rules.includes(r.id)) ? [] : [`決まり ${r.id} を使う場所がありません（Operation の satisfies か preserves）`]),
    ...(r.covered || now.scenarios.some((s) => s.keeps.includes(r.id)) ? [] : [`決まり ${r.id} を確かめるものがありません。シナリオの keeps に書くか、シナリオにならないなら、確かめるテストを AEL の verified_by に書いてください`]),
  ]);
}

/** 変えた決まりとシナリオを、対象でないプロジェクトも使っていないか。 */
function elsewhere(now: Model, before: Model, moves: Move[], others: Seen[]): string[] {
  const rules = new Set(changedRules(now, before));
  const moved = new Set(moves.filter((m) => m.is).map((m) => m.id));
  return others.flatMap((s) => {
    const used = [
      ...new Set([
        ...s.now.places.flatMap((p) => p.rules.filter((r) => rules.has(r)).map((r) => `決まり ${r}`)),
        ...dutiesOf([s]).filter((d) => moved.has(d.scenario.id)).map((d) => `シナリオ ${d.scenario.id}`),
      ]),
    ];
    return used.length ? [`変えた${used.join("、")} を ${s.project.name} も使っています。epic.md の「- 対象:」に ${s.project.name} を足し、cupola epic でもう一度開いてください`] : [];
  });
}

/** モデルの間の約束の穴。止めるのは、このエピックで出来たものだけ。前からあるものは知らせる。 */
function newGaps(now: Model, before: Model, tell: string[]): string[] {
  const olds = new Set(contractGaps(before, []));
  const gaps = contractGaps(now, tell);
  tell.push(...gaps.filter((g) => olds.has(g)));
  return gaps.filter((g) => !olds.has(g));
}

const sameDecision = (a: Decision, b: Decision) =>
  a.by === b.by && plain(a.statement) === plain(b.statement) && plain(a.words ?? "") === plain(b.words ?? "");
const changedDecisions = (now: Model, before: Model) =>
  before.decisions.flatMap((was) => {
    const is = now.decisions.find((d) => d.id === was.id);
    return is && sameDecision(is, was) ? [] : [{ was, is }];
  });

/** 一つの決定の id を、二行以上が指している所。AEL には一つしか残らない。 */
export function doubled(h: Handover, rules: { has(id: string): boolean }): string[] {
  const ids = [...h.requirements, ...h.looks, ...h.decisions].flatMap((i) => (i.to && i.to !== "なし" && !rules.has(i.to) ? [i.to] : []));
  return [...new Set(ids.filter((id, n) => ids.indexOf(id) !== n))].map(
    (id) => `決定 ${id} を指す行が二つ以上あります。一つの決定なら一行にまとめ、別の決定なら id を分けてください`,
  );
}

function decisionGaps(h: Handover, now: Model, before: Model, tell: string[]): string[] {
  const rules = new Set(now.rules.map((r) => r.id));
  const gaps = doubled(h, rules);
  const mine = [...h.requirements, ...h.looks, ...h.decisions];
  const check = (i: Item) => {
    if (!i.to) return gaps.push(`「${i.text}」に、AEL の決定の id がありません（→ id。組み込まない AI の決定なら → なし）`);
    if (h.requirements.includes(i) && rules.has(i.to)) {
      if (i.by === "人") gaps.push(`人の要件「${i.text}」は、決まりではなく決定の id につないでください。本人の言葉が AEL に残りません`);
      return;
    }
    if (i.to === "なし") {
      if (i.by === "人") gaps.push(`人の決定「${i.text}」は、AEL に残してください（→ なし にはできません）`);
      return;
    }
    const d = now.decisions.find((x) => x.id === i.to);
    if (!d) gaps.push(`決定 ${i.to} が AEL にありません（「${i.text}」）`);
    else if (d.by !== i.by) gaps.push(`決定 ${i.to} の by が「${d.by ?? "なし"}」ですが、引き継ぎテキストでは「${i.by}」です`);
    else if (plain(d.statement) !== plain(i.text))
      gaps.push(`決定 ${i.to} の文が、AEL（「${d.statement}」）と引き継ぎテキスト（「${i.text}」）で違います。後から決めた方に合わせてください`);
    else if (i.by === "人" && plain(d.words ?? "") !== plain(i.because))
      gaps.push(`決定 ${i.to} の words が、引き継ぎテキストの引用「${i.because}」と違います`);
    else if (i.why && plain(d.rationale ?? "") !== plain(i.why))
      gaps.push(`決定 ${i.to} の rationale が、引き継ぎテキストにある本人の理由「${i.why}」と違います`);
  };
  for (const i of mine) check(i);
  const asked = new Set(mine.filter((i) => i.by === "人").map((i) => i.to));
  const gone = new Map(h.goneDecisions.filter((i) => i.by === "人").map((i) => [i.to, i.because]));
  for (const { was, is } of changedDecisions(now, before)) {
    const what = `${was.id}「${was.statement}」`;
    if (was.by !== "人") tell.push(is ? `AI の決定を変えました: ${what} → 「${is.statement}」` : `AI の決定をやめました: ${what}`);
    else if (is ? !asked.has(was.id) : !gone.has(was.id))
      gaps.push(
        `人の決定 ${what}（「${was.words}」）を${is ? "変えて" : "消して"}います。本人に聞き、${is ? `答えを [人] … → ${was.id}` : `「なくなる決定」に [人] … → ${was.id}`} と書いてください`,
      );
    else if (plain(was.words ?? "") === plain((is ? is.words : gone.get(was.id)) ?? "") && plain(was.statement) !== plain(is?.statement ?? ""))
      gaps.push(`人の決定 ${what}を、前と同じ言葉「${was.words}」のまま${is ? "変えて" : "消して"}います。本人に聞き直し、その答えを引用してください`);
  }
  for (const d of now.decisions) if (!d.by && !before.decisions.some((o) => o.id === d.id)) gaps.push(`決定 ${d.id} に by がありません。decided.Decided で書いてください`);
  return gaps;
}

function anchorGaps(s: Side): string[] {
  const places = s.now.places.filter((p) => p.id.includes("::"));
  return [
    ...places.filter((p) => p.anchors.length === 0).map((p) => `場所 ${p.id} がコードにつながっていません（impl.Bind の code）`),
    ...codeOf(s, places.map((p) => p.id)).lost.map((l) => `場所 ${l} のコードが見つかりません。AEL が読めない言語なら impl.file でつないでください`),
  ];
}

/** プロジェクトの設定に書いた、そのプロジェクトの検査。 */
function ownCheck(s: Side): string[] {
  if (!s.project.check) return [];
  const r = run("sh", ["-c", s.project.check], s.dir);
  return r.code === 0 ? [] : [`${s.project.name}: ${s.project.check} が通りません\n${(r.out + r.err).trim()}`];
}

/** ベースから変わったファイル。まだコミットしていないものも入る。 */
export function changedFiles(s: Pick<Side, "dir" | "fork">): string[] {
  return [
    ...git(s.dir, "diff", "--name-only", "--relative", s.fork).split("\n"),
    ...git(s.dir, "ls-files", "--others", "--exclude-standard").split("\n"),
  ].filter(Boolean);
}
const codeChanged = (s: Side) => changedFiles(s).some((f) => !/^\.(ael|cupola|claude|quintael)\//.test(f));

/** ファイルごとの、変わった行の数。頼んでいない大きな変更に、人が気づけるように。 */
function sizes(s: Side): string[] {
  const files = git(s.dir, "diff", "--numstat", "--relative", s.fork, "--", ".", ":(exclude).cupola", ":(exclude).ael", ":(exclude).quintael")
    .split("\n")
    .filter(Boolean)
    .map((l) => l.split("\t"));
  for (const f of git(s.dir, "ls-files", "--others", "--exclude-standard", "--", ".", ":(exclude).cupola", ":(exclude).ael", ":(exclude).quintael").split("\n").filter(Boolean))
    files.push([String(readFileSync(join(s.dir, f), "utf8").split("\n").length), "0", f]);
  return files.length ? [`${s.project.name} で変わった所: ${files.map(([a, d, f]) => `${f} +${a} -${d}`).join("、")}`] : [];
}

/** この変更で足した行と、消した所のすぐ後の行。 */
function movedLines(s: Side): Set<string> {
  const moved = new Set<string>();
  let file = "";
  let line = 0;
  for (const l of git(s.dir, "diff", "-U0", "--relative", s.fork).split("\n")) {
    if (l.startsWith("+++ ")) file = l.slice(6);
    else if (l.startsWith("@@")) {
      line = Number(/\+(\d+)/.exec(l)?.[1]);
      moved.add(`${file}:${line}`);
    }
    else if (l.startsWith("+")) moved.add(`${file}:${line++}`);
  }
  return moved;
}

/** この変更で足した行のうち、決まりに触れていそうなのに、どの場所にも入っていないもの。 */
function strays(s: Side): string[] {
  const added = movedLines(s);
  const { hits, likes } = looseOf(s, s.now, s.now.rules);
  const loose = [
    ...hits.filter((h) => added.has(`${h.file}:${h.line}`) && !isTest(h.file) && !isDoc(h.file) && !isImport(h)).map((h) => `${h.file}:${h.line}（${h.clue}）`),
    ...likes.filter((l) => l.lines.filter((n) => added.has(`${l.file}:${n}`)).length * 2 > l.lines.length).map((l) => `${l.file}:${l.from}-${l.to}（${l.names.slice(0, 4).join("、")}）`),
  ];
  return loose.length
    ? [`${s.project.name} に足した所で、決まりに触れていそうなのに、どの場所にもひも付いていないもの: ${loose.slice(0, 8).join("、")}`]
    : [];
}

function touchedPlaces(s: Side): string[] {
  const moved = [...movedLines(s)].map((m) => m.split(":") as [string, string]);
  // 決まりの値は、場所の関数の外（ファイルの頭の定数など）にあることも多いので、同じファイルなら言う。
  const places = codeOf(s, s.now.places.filter((p) => p.rules.length).map((p) => p.id))
    .found.filter((l) => moved.some(([f]) => f === l.file))
    .map((l) => l.place);
  const rules = new Set(s.now.places.filter((p) => places.includes(p.id)).flatMap((p) => p.rules));
  const said = s.now.decisions.filter((d) => d.by === "人" && d.rules.some((r) => rules.has(r))).map((d) => `「${d.words}」`);
  return places.length
    ? [`${s.project.name} の、決まりを使う場所のファイルを直しています（${[...new Set(places)].join("、")}）${said.length ? `。人の決定 ${said.slice(0, 6).join("")} が変わっていないか見てください` : ""}。決まりが変わるなら「モデル: かかる」です`]
    : [];
}

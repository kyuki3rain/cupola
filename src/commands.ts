import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ael, labelOf, readModel } from "./ael.ts";
import { doubled, type Look, epicFile, look, reposOf, STAGES } from "./epic.ts";
import { linesOf, markOf, parseHandover, type Scenario, isTouched, titleOf, withAgreement, withoutAgreement } from "./formats.ts";
import { git, gitOk, shell, Stop, tail } from "./run.ts";
import { askRead } from "./proof.ts";
import { changeOf, digest, dutiesOf, type Reach, remember, runAll } from "./tests.ts";
import {
  addTree,
  branchOf,
  hasBranch,
  homeOf,
  isOpen,
  isOurs,
  notOurs,
  openEpics,
  placeOf,
  type Project,
  type Tower,
  TREES,
  treeOf,
} from "./tower.ts";
import { isGo, saidIn, setTimes, timesOf, type Word, wordsOf } from "./words.ts";

const PACKAGE = fileURLToPath(new URL("..", import.meta.url));
type Say = (line: string) => void;

// ---- 始める

const CONFIG = `# Cupola 0.5
base: main
projects:
  app:
    path: .                    # ほかのリポジトリなら、ここからの道（例: ../shop-web）
    # base: main               # このプロジェクトだけベースブランチが違う時
    # setup: npm ci            # ワークツリーを作った後に一度動かす
    # 全部のテスト。結果を JUnit XML か go test -json で "$CUPOLA_REPORT" に書く
    # test: node --test --test-reporter=junit --test-reporter-destination="$CUPOLA_REPORT"
    # check: npx quintael check   # 決まりの検査。無ければ ael check
    # sends: [mailer]          # テストで出したデータを渡す先のプロジェクト。両方のテストで同じデータを使う
    # by: bessemer             # 自分の進め方を持つ道具で変えるプロジェクト。Cupola は見て、テストを流すだけ
`;
// npx は使わない。入っていない時に、npm にある同じ名前の別のものが動く。
const HOOK =
  'PATH="$PATH:$CLAUDE_PROJECT_DIR/node_modules/.bin"; if command -v cupola >/dev/null; then cupola hear --hook; fi';

export function init(cwd: string, say: Say): void {
  const root = git(cwd, "rev-parse", "--show-toplevel");
  const put = (path: string, text: string) => {
    if (existsSync(join(root, path))) return;
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
    say(`作りました: ${path}`);
  };
  put(".cupola/config.yaml", CONFIG);
  put(".cupola/.gitignore", "worktrees/\n");
  cpSync(join(PACKAGE, "skills/cupola"), join(root, ".claude/skills/cupola"), { recursive: true });
  writeFileSync(join(root, ".claude/skills/cupola/formats.md"), formats());
  say("入れました: .claude/skills/cupola/");
  const at = join(root, ".claude/settings.json");
  const settings = existsSync(at) ? JSON.parse(readFileSync(at, "utf8")) : {};
  const old = ((settings.hooks?.UserPromptSubmit ?? []) as { hooks?: { command?: string }[] }[]).flatMap((h) => h.hooks ?? []).filter((h) => /^npx .*cupola hear/.test(h.command ?? ""));
  if (old.length) {
    for (const h of old) h.command = HOOK;
    writeFileSync(at, `${JSON.stringify(settings, null, 2)}\n`);
    say("人の発言を記録するフックを、npx を使わないものに替えました: .claude/settings.json");
  } else if (!JSON.stringify(settings.hooks ?? {}).includes("cupola hear")) {
    settings.hooks ??= {};
    settings.hooks.UserPromptSubmit = [
      ...(settings.hooks.UserPromptSubmit ?? []),
      { hooks: [{ type: "command", command: HOOK }] },
    ];
    writeFileSync(at, `${JSON.stringify(settings, null, 2)}\n`);
    say("人の発言を記録するフックを入れました: .claude/settings.json");
  }
  if (gitOk(root, "check-ignore", "-q", ".claude/skills/cupola/SKILL.md"))
    say("注意: .gitignore が .claude を外しているので、スキルとフックがコミットに入りません。.claude/skills と .claude/settings.json を入れられるようにしてください");
  say("次: .cupola/config.yaml の projects を書いて、コミットしてください");
}

/** 共通フォーマットの説明に、見本を付けたもの。 */
function formats(): string {
  const at = (f: string) => readFileSync(join(PACKAGE, "shared", f), "utf8");
  const samples = ["case.md", "epic.md", "handover.md", "scenarios.k", "tests.k", "decision.k"].map(
    (f) => `## 見本: ${f}\n\n\`\`\`\`\n${at(`samples/${f}`).trim()}\n\`\`\`\`\n`,
  );
  return `${at("README.md").replace(/\]\((samples\/|decided|scenario|formats)[^)]*\)/g, "]").replace(/\[([^\]]+)\](?!\()/g, (all, x) => (/\.(md|k|ts)$/.test(x) ? x : all))}\n${samples.join("\n")}`;
}

// ---- ケースとエピック

const caseDir = (tree: string) => join(tree, ".cupola/cases");
const numbersIn = (dir: string) =>
  existsSync(dir) ? readdirSync(dir).flatMap((f) => (/^\d+\.md$/.test(f) ? [Number.parseInt(f)] : [])) : [];

/** 進んでいるエピックが持って行ったものも含めた、ケースの番号。 */
function allCases(t: Tower): number[] {
  const named = git(t.root, "branch", "--format=%(refname:short)", "--list", "epic/*").match(/(?<=^epic\/)\d+/gm) ?? [];
  return [...numbersIn(caseDir(t.root)), ...openEpics(t).flatMap((e) => numbersIn(caseDir(treeOf(t, e, "epic")))), ...named.map(Number)];
}

export function addCase(t: Tower, text: string, say: Say): void {
  if (!titleOf(text)) throw new Stop("ケースの1行目は「# 題名」にしてください");
  const number = Math.max(0, ...allCases(t)) + 1;
  mkdirSync(caseDir(t.root), { recursive: true });
  writeFileSync(join(caseDir(t.root), `${number}.md`), `${text.trim()}\n`);
  say(`ケース ${number} を置きました: .cupola/cases/${number}.md`);
}

/** プロジェクトを、そのワークツリーで使えるようにする。もうあれば何もしない。`fresh` は、監視塔のワークツリーを今作ったか。 */
function openProject(t: Tower, epic: string, p: Project, kind: "epic" | "try", fresh: boolean, say: Say): void {
  const tree = treeOf(t, epic, kind);
  const at = placeOf(t, tree, p);
  const made = isOurs(t, p) ? fresh : !isOpen(t, tree, p);
  if (made && !isOurs(t, p)) {
    const repo = homeOf(t, p);
    const branch = branchOf(epic);
    if (kind === "try") addTree(t, repo, at, ["--detach", hasBranch(repo, branch) ? branch : p.base]);
    else addTree(t, repo, at, hasBranch(repo, branch) ? [branch] : ["-b", branch, p.base]);
    // 監視塔の git からは見えないようにする。
    const exclude = join(dirname(t.store), "info/exclude");
    const line = `/${at.slice(tree.length + 1)}/`;
    const now = existsSync(exclude) ? readFileSync(exclude, "utf8") : "";
    mkdirSync(dirname(exclude), { recursive: true });
    if (!now.split("\n").includes(line)) writeFileSync(exclude, `${now.replace(/\n?$/, "\n")}${line}\n`);
  }
  if (made && p.setup) {
    say(`${p.name}: ${p.setup}`);
    const r = shell(p.setup, at);
    if (r.code !== 0) throw new Stop(`${p.name} の setup が失敗しました（${at}）\n${tail(r.out, 20)}`);
  }
}

/** シナリオと決まりを書けるようにする。見た目だけの直しには要らないので、エピックを開いた時には置かない。 */
function equip(p: Project, at: string): void {
  if (!existsSync(join(at, ".ael"))) {
    const r = ael(at, "init", "--root", at);
    if (r.code !== 0) throw new Stop(`${p.name} で ael init が失敗しました\n${r.out}${r.err}`);
    writeFileSync(
      join(at, ".ael/system.k"),
      `import ael
import ael.impl
import ael.ref

ael.Component("${p.name.replace(/-/g, "_")}") {
    title = "${p.name}"
    statement = "${p.name} の全体。決まりを使う場所だけを、触る時に書き足す。"
}
impl.Bind(ref.component("${p.name.replace(/-/g, "_")}")) { owns = [impl.glob("**")] }
`,
    );
  }
  mkdirSync(join(at, ".ael/ext"), { recursive: true });
  for (const f of ["decided.k", "scenario.k"]) if (!existsSync(join(at, ".ael/ext", f))) copyFileSync(join(PACKAGE, "shared", f), join(at, ".ael/ext", f));
}

/** エピックの今の姿。モデルにかかるなら、.ael の準備もする。 */
export function see(t: Tower, epic: string): Look {
  const l = look(t, epic);
  if (!l.epic.model || l.sides.every((s) => existsSync(join(s.dir, ".ael/ext/scenario.k")) && existsSync(join(s.dir, ".ael/ext/decided.k")))) return l;
  for (const s of l.sides) equip(s.project, s.dir);
  return look(t, epic);
}

export function openEpic(t: Tower, number: string, short: string | undefined, names: string[], say: Say): void {
  const known = [...new Set([...openEpics(t), ...(git(t.root, "branch", "--format=%(refname:short)", "--list", "epic/*").match(/(?<=^epic\/).+/gm) ?? [])])];
  // 番号かエピックの名前の後にプロジェクトの名前だけが続けば、今あるエピックに対象を足す。
  const adds = short === undefined || t.projects.some((p) => p.name === short);
  const old = known.find((e) => e === number || e === `${number}-${short}` || (adds && e.startsWith(`${number}-`)));
  if (!old && !(/^\d+$/.test(number) && /^[a-z0-9-]+$/.test(short ?? "")))
    throw new Stop("cupola epic <ケース番号> <短い名前（英小文字とハイフン）> [プロジェクト…]");
  const epic = old ?? `${number}-${short}`;
  const wanted = old && short && old !== `${number}-${short}` ? [short, ...names] : names;
  const tree = treeOf(t, epic, "epic");
  // 開けないと分かっているものは、枝とワークツリーを作る前に止める。
  if (!old && !existsSync(join(caseDir(t.root), `${number}.md`))) throw new Stop(`ケース ${number} がありません`);
  const driven = t.projects.find((p) => p.by && (wanted.includes(p.name) || t.projects.length === 1));
  if (driven) throw new Stop(notOurs(driven));
  const fresh = !existsSync(tree);
  if (fresh) addTree(t, t.root, tree, hasBranch(t.root, branchOf(epic)) ? [branchOf(epic)] : ["-b", branchOf(epic), t.base]);
  const id = epic.split("-")[0]!;
  const at = join(caseDir(tree), `${id}.md`);
  const loose = join(caseDir(t.root), `${id}.md`);
  if (!existsSync(at)) {
    if (!existsSync(loose)) throw new Stop(`ケース ${id} がありません`);
    mkdirSync(caseDir(tree), { recursive: true });
    copyFileSync(loose, at);
    // まだコミットしていないケースは、エピックと一緒に届く。
    if (!gitOk(t.root, "ls-files", "--error-unmatch", loose)) rmSync(loose);
  }
  const doc = epicFile(tree, epic, "epic.md");
  const written = existsSync(doc) ? (/^- 対象[:：]\s*(.*)$/m.exec(readFileSync(doc, "utf8"))?.[1] ?? "").split(/[,、\s]+/) : [];
  const targets = [...new Set([...written, ...wanted, ...(t.projects.length === 1 ? [t.projects[0]!.name] : [])])].filter(Boolean);
  const projects = targets.map((n) => {
    const p = t.projects.find((x) => x.name === n);
    if (!p) throw new Stop(`${n} は .cupola/config.yaml の projects にありません`);
    return p;
  });
  if (projects.length === 0) throw new Stop(`どのプロジェクトですか: ${t.projects.map((p) => p.name).join("、")}`);
  if (!existsSync(doc)) {
    mkdirSync(dirname(doc), { recursive: true });
    writeFileSync(
      doc,
      `# \n\n- ケース: ${id}\n${t.projects.length > 1 ? `- 対象: ${targets.join(", ")}\n` : ""}- モデル: かかる\n\n## すること\n\n\n## しないこと\n\n`,
    );
  } else if (targets.some((n) => !written.includes(n)) && t.projects.length > 1)
    writeFileSync(doc, readFileSync(doc, "utf8").replace(/^- 対象[:：].*$/m, `- 対象: ${targets.join(", ")}`));
  for (const p of projects) openProject(t, epic, p, "epic", fresh, say);
  if (!timesOf(t, epic).opened) setTimes(t, epic, { opened: new Date().toISOString() });
  say(`エピック ${epic}: ${tree}`);
  for (const p of projects) say(`  ${p.name}: ${placeOf(t, tree, p)}`);
}

// ---- 触る

export function tryOut(t: Tower, epic: string, say: Say): void {
  const tree = treeOf(t, epic, "try");
  const l = see(t, epic);
  const fresh = !existsSync(tree);
  if (fresh) addTree(t, t.root, tree, ["--detach", branchOf(epic)]);
  for (const s of l.sides) openProject(t, epic, s.project, "try", fresh, say);
  say("プロトタイプの置き場所（捨てるので、コミットしない）:");
  for (const s of l.sides) say(`  ${s.project.name}: ${placeOf(t, tree, s.project)}`);
  say(`合意を書く場所: ${epicFile(l.tree, epic, "handover.md")}`);
  for (const s of l.sides) say(`シナリオを書く場所: ${join(s.dir, ".ael/scenarios.k")}`);
}

function throwAway(t: Tower, epic: string, kind: "epic" | "try"): void {
  const tree = treeOf(t, epic, kind);
  for (const p of t.projects)
    if (!isOurs(t, p) && existsSync(join(placeOf(t, tree, p), ".git")))
      git(homeOf(t, p), "worktree", "remove", "--force", placeOf(t, tree, p));
  if (existsSync(tree)) git(t.root, "worktree", "remove", "--force", tree);
}

export function agree(t: Tower, epic: string, words: string, say: Say): void {
  const times = timesOf(t, epic);
  mustHaveSaid(t, words, times.agreed ?? times.opened);
  const file = epicFile(treeOf(t, epic, "epic"), epic, "handover.md");
  if (!existsSync(file)) throw new Stop(`先に、触って決まったことを書いてください: ${file}`);
  const text = readFileSync(file, "utf8");
  const h = parseHandover(withoutAgreement(text));
  if (h.errors.length) throw new Stop(h.errors.join("\n"));
  const { moves } = see(t, epic);
  if (!moves.some(isTouched)) throw new Stop("触ったシナリオがありません。.ael/scenarios.k に書いてください");
  writeFileSync(file, withAgreement(text, words, markOf(h.value, moves)));
  setTimes(t, epic, { ...(times.opened ? { opened: times.opened } : {}), agreed: new Date().toISOString() });
  say(`合意を書きました: 「${words}」`);
}

/** `after` より後の発言だけを数える。前の合意やマージの言葉は、使い回せない。 */
function mustHaveSaid(t: Tower, words: string, after?: string): Word {
  const all = wordsOf(t);
  const hit = saidIn(all, words, after);
  if (hit) return hit;
  if (saidIn(all, words)) throw new Stop(`「${words}」は、今の中身を見る前の言葉です。今のものを触ってもらってから、もう一度聞いてください`);
  throw new Stop(`「${words}」が、人の発言に見つかりません。本人の言葉をそのまま引用してください（最近の発言は cupola words）`);
}

// ---- 組み込む

/** 題名にする。 */
const shorten = (s: string) => {
  const one = s.split("。")[0]!;
  return one.length <= 32 ? one : `${one.slice(0, 31)}…`;
};

/** 引き継ぎテキストの、id の付いた決定を AEL へ写す。考える所は無いので機械でする。 */
export function weave(t: Tower, epic: string, say: Say): void {
  const l = see(t, epic);
  if (!l.handover || (l.epic.prototype && !l.handover.agreement)) throw new Stop(l.epic.prototype ? "先に、触って合意してください" : "先に handover.md を書いてください");
  const rules = new Map(l.sides.flatMap((s) => s.now.rules.map((r) => [r.id, r])));
  const twice = doubled(l.handover, rules);
  if (twice.length) throw new Stop(`まだ何も写していません。\n${twice.join("\n")}`);
  const governed = new Set(l.moves.flatMap((m) => m.is?.keeps ?? []));
  if (governed.size === 0) throw new Stop("まだ何も写していません。先に、AEL に決まりを書き、シナリオの keeps に守る決まりを書いてください");
  const kcl = (s: string) => JSON.stringify(s).replace(/\$/g, "$$$$");
  for (const i of [...l.handover.decisions, ...l.handover.looks, ...l.handover.requirements]) {
    if (!i.to || i.to === "なし" || rules.has(i.to)) continue;
    if (!/^[a-z][a-z0-9_]*$/.test(i.to)) throw new Stop(`決定の id は英小文字と _ で書いてください: ${i.to}`);
    if (l.sides.some((s) => s.now.decisions.some((d) => d.id === i.to))) continue;
    for (const x of i.over ?? []) if (!rules.has(x)) throw new Stop(`決定 ${i.to} が効く決まり ${x} が AEL にありません`);
    for (const s of l.sides) {
      const over = (i.over ?? [...governed]).filter((g) => s.now.rules.some((r) => r.id === g));
      if (over.length === 0) continue;
      const file = join(s.dir, ".ael/decisions.k");
      const now = existsSync(file) ? readFileSync(file, "utf8") : "import ael.ref\nimport ext.decided\n";
      if (now.includes(`decided.Decided(${kcl(i.to)})`)) continue;
      writeFileSync(
        file,
        `${now.trimEnd()}\n\ndecided.Decided(${kcl(i.to)}) {
    title = ${kcl(shorten(i.text))}
    statement = ${kcl(i.text)}
    rationale = ${kcl(i.by === "人" ? (i.why ?? "理由は聞いていない。") : i.because)}
    by = ${kcl(i.by)}${i.by === "人" ? `\n    words = ${kcl(i.because)}` : ""}
    governs = [${over.map((g) => `ref.${rules.get(g)!.kind}(${kcl(g)})`).join(", ")}]
}\n`,
      );
      say(`写しました: 決定 ${i.to} → ${s.project.name} の .ael/decisions.k`);
    }
  }
  for (const line of report(look(t, epic))) say(line);
}

// ---- 作り直す

export function build(t: Tower, epic: string, say: Say): void {
  const l = look(t, epic);
  if (!l.epic.model) throw new Stop("モデル: かからない の時は、エピックのワークツリーで直接直します（build.md の「仕上げる」へ）");
  if (STAGES.indexOf(l.stage) < STAGES.indexOf("作り直す")) throw new Stop(report(l).join("\n"));
  throwAway(t, epic, "try");
  const h = epicFile(l.tree, epic, "handover.md");
  const moved = new Set(l.moves.map((m) => m.id));
  say(`# ${l.epic.title} を作る

${l.epic.prototype ? "プロトタイプは捨てました。" : ""}ここに書いてあることだけを見て、今のコードから作ってください。

## 場所
${l.sides.map((s) => `- ${s.project.name}: ${s.dir}`).join("\n")}

## 範囲
${l.epic.does.map((i) => `- する: ${i.text}`).join("\n")}
${l.epic.doesNot.map((i) => `- しない: ${i.text}`).join("\n")}
`);
  const told = new Set(l.handover ? [...l.handover.requirements, ...l.handover.looks, ...l.handover.decisions].map((i) => i.to) : []);
  if (l.handover) say(`## ${l.epic.prototype ? "合意したこと" : "作るもの"}（${h}）\n\n${readFileSync(h, "utf8").replace(/^# .*\n/, "").replace(/^## /gm, "### ").trim()}\n`);
  for (const s of l.sides) {
    const duties = dutiesOf([s]);
    const mine = duties.filter((d) => moved.has(d.scenario.id));
    const used = new Set(mine.flatMap((d) => d.scenario.keeps));
    say(`## ${s.project.name}\n\n### シナリオ（${join(s.dir, ".ael")}）\n`);
    for (const x of new Set(mine.map((d) => d.scenario))) say(`${sceneOf(x)}\n`);
    for (const m of l.moves) if (!m.is && s.before.scenarios.some((x) => x.id === m.id)) say(`なくなる: ${m.id} ${m.was!.title}\n`);
    say("### 決まりと、前からある決定\n");
    for (const r of s.now.rules.filter((r) => used.has(r.id))) say(`- ${r.id}: ${r.text.split("\n").slice(1).join(" ")}`);
    const still = new Set(s.now.places.filter((p) => mine.some((d) => d.place === p.id)).flatMap((p) => p.rules));
    for (const r of s.now.rules.filter((r) => still.has(r.id) && !used.has(r.id))) say(`- 同じ場所の、変えない決まり ${r.id}: ${r.text.split("\n").slice(1).join(" ")}`);
    for (const d of s.now.decisions.filter((d) => d.rules.some((r) => used.has(r)) && !told.has(d.id))) say(`- 決定 [${d.by ?? "?"}] ${d.id}: ${d.statement}`);
    say("\n### 場所と、そこで確かめるシナリオ\n");
    for (const p of s.now.places.filter((p) => mine.some((d) => d.place === p.id))) {
      const here = duties.filter((d) => d.place === p.id);
      say(`- ${p.id}「${p.title}」${p.anchors.join("、") || "（まだコードが無い。作ったら impl.Bind で code をつなぐ）"}`);
      say(`  テストが要る: ${here.filter((d) => d.tests.length === 0).map((d) => d.scenario.id).join("、") || "なし"}`);
      const old = here.filter((d) => d.tests.length && moved.has(d.scenario.id));
      if (old.length) say(`  文が変わったので、つないであるテストも直す: ${old.map((d) => `${d.scenario.id}（${d.tests.map(labelOf).join("、")}）`).join("、")}`);
    }
    say(`\n- 今ある部品を探す: cupola where <言葉>\n- 直す前にファイルの決まりを見る: ael contract <ファイル>`);
    say(`- テスト: ${s.project.test ?? "まだコマンドが無い。.cupola/config.yaml の test に書く"}\n`);
  }
  say(guide("maker.md"));
}
const guide = (f: string) => readFileSync(join(PACKAGE, "skills/cupola", f), "utf8").trim();
const sceneOf = (s: Scenario) => `${s.id === s.title ? "" : `${s.id}: `}${s.title}${s.deep ? "（AI が足した）" : ""}\n${linesOf(s).map((x) => `  ${x}`).join("\n")}`;

/** 今のシナリオを、人が読める形で出す。言葉があれば、それを含むものだけ。 */
export function scenarios(t: Tower, words: string[], say: Say): void {
  const all = new Map(t.projects.flatMap((p) => (existsSync(placeOf(t, t.here, p)) ? readModel(placeOf(t, t.here, p)).scenarios : [])).map((s) => [s.id, sceneOf(s)]));
  const hit = [...all.values()].filter((x) => words.every((w) => x.includes(w)));
  for (const x of hit) say(`${x}\n`);
  if (hit.length === 0) say("シナリオはありません");
}

export const read = (t: Tower, epic: string, all: boolean, say: Say) => {
  const l = look(t, epic);
  if (l.stage !== "仕上げる") throw new Stop(report(l).join("\n"));
  askRead(t, l, all, guide("reader.md"), say);
};

// ---- 確かめる

export function report(l: Look): string[] {
  const step = STAGES.indexOf(l.stage) + 1;
  return [
    `${l.name}「${l.epic.title}」 段 ${step}/5: ${l.stage}${l.todo.length ? "" : "（直す所はありません。人に触ってもらい、「いいね、入れて」のようにマージまで言われたら、その言葉で cupola merge）"}`,
    ...l.todo.map((x) => `✗ ${x}`),
    ...l.tell.map((x) => `・${x}`),
  ];
}

export function status(t: Tower, say: Say): void {
  const open = openEpics(t);
  for (const e of open) {
    for (const line of report(look(t, e))) say(line);
    say(`  場所: ${treeOf(t, e, "epic")}`);
  }
  const taken = new Set(open.map((e) => Number(e.split("-")[0])));
  const done = new Set(
    git(t.root, "ls-tree", "-d", "--name-only", t.base, ".cupola/epics/").split("\n").map((p) => Number(/(\d+)-[^/]*$/.exec(p)?.[1])),
  );
  const waiting = numbersIn(caseDir(t.root)).filter((n) => !taken.has(n) && !done.has(n)).sort((a, b) => a - b);
  for (const n of waiting) say(`ケース ${n}「${titleOf(readFileSync(join(caseDir(t.root), `${n}.md`), "utf8"))}」 まだ始めていません`);
  if (open.length + waiting.length === 0) say("進んでいるエピックも、待っているケースもありません");
}

export function test(t: Tower, epic: string, say: Say): boolean {
  const l = look(t, epic);
  if (STAGES.indexOf(l.stage) < STAGES.indexOf("作り直す")) throw new Stop(report(l).join("\n"));
  const reach: Reach = (name) => {
    const side = l.sides.find((s) => s.project.name === name);
    if (side) return { dir: side.dir, now: side.now, sends: side.project.sends ?? [], side };
    const p = t.projects.find((p) => p.name === name);
    return p && { dir: homeOf(t, p), now: readModel(homeOf(t, p)), sends: p.sends ?? [] };
  };
  const ok = runAll(l.sides, reach, true, logOf(t, epic), say);
  remember(l.tower, epic, l.sides, ok);
  const times = timesOf(t, epic);
  const of = shownOf(l);
  if (ok && times.shown?.of !== of) setTimes(t, epic, { ...times, shown: { of, at: new Date().toISOString() } });
  return ok;
}
/** 人に見せる中身の印。コードと .ael の変更と、引き継ぎテキストの要件と見せ方。 */
const shownOf = (l: Look) => digest(changeOf(l.tower, l.sides), l.handover ? markOf(l.handover, l.moves) : "");
const logOf = (t: Tower, name: string) => join(t.store, "runs", `${name}.log`);

/** エピックと関係なく、今いるチェックアウトの全部のプロジェクトで流す。CI で使う。 */
export function testAll(t: Tower, say: Say): boolean {
  const sides = t.projects.map((project) => {
    const dir = placeOf(t, t.here, project);
    return { project, dir, now: readModel(dir) };
  });
  const reach: Reach = (name) => {
    const s = sides.find((s) => s.project.name === name);
    return s && { ...s, sends: s.project.sends ?? [] };
  };
  const ok = runAll(sides, reach, false, logOf(t, "all"), say);
  for (const s of sides) {
    const bare = s.now.places.filter((p) => p.id.includes("::") && p.rules.length && !dutiesOf([s]).some((d) => d.place === p.id)).map((p) => p.id);
    if (bare.length) say(`・${s.project.name} の、決まりを使うのにシナリオの無い場所（何も確かめていません）: ${bare.join("、")}`);
  }
  return ok;
}

// ---- 届ける

export function merge(t: Tower, epic: string, words: string, say: Say): void {
  let l = look(t, epic);
  if (l.stage !== "仕上げる" || l.todo.length) throw new Stop(report(l).join("\n"));
  const times = timesOf(t, epic);
  if (times.shown?.of !== shownOf(l)) throw new Stop("cupola test が通った後で、引き継ぎテキストの要件か見せ方が変わっています。cupola test を通し、もう一度触ってもらってください");
  const said = mustHaveSaid(t, words, times.shown.at);
  if (!isGo(said.text)) throw new Stop(`「${said.text}」は、マージしてよいとまでは言っていません。「マージして」か「入れて」と言われるまで待ってください`);
  if (!l.epic.prototype && l.handover) {
    // 触るのもマージも一度で済ませる時は、この言葉が合意になる。
    const file = epicFile(l.tree, epic, "handover.md");
    writeFileSync(file, withAgreement(readFileSync(file, "utf8"), words, markOf(l.handover, l.moves)));
    git(l.tree, "add", file);
    if (!gitOk(l.tree, "diff", "--cached", "--quiet")) git(l.tree, "commit", "-qm", `合意: 「${words}」`);
    l = look(t, epic);
  }
  const branch = branchOf(epic);
  const repos = reposOf(t, l.tree, l.sides);
  const agreed = l.handover?.agreement?.words;
  for (const { home, base } of repos) {
    if (gitOk(home, "merge-base", "--is-ancestor", branch, base)) continue;
    git(home, "merge", "--no-ff", "-q", "-m", `${l.epic.title}\n\nケース: ${l.epic.case}${agreed && agreed !== words ? `\n触った時: 「${agreed}」` : ""}\nマージ: 「${words}」`, branch);
    say(`マージしました: ${home} の ${base}`);
  }
  throwAway(t, epic, "try");
  throwAway(t, epic, "epic");
  for (const { home } of repos) if (hasBranch(home, branch)) git(home, "branch", "-d", branch);
}

import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ael, readModel } from "./ael.ts";
import { type Look, epicFile, look, STAGES } from "./epic.ts";
import { FEATURES, featuresIn } from "./features.ts";
import { markOf, parseHandover, plain, titleOf, withAgreement } from "./formats.ts";
import { git, gitOk, shell, Stop, tail } from "./run.ts";
import { remember, runAll, turnsOf } from "./scenarios.ts";
import {
  addTree,
  branchOf,
  hasBranch,
  homeOf,
  isOpen,
  isOurs,
  openEpics,
  placeOf,
  type Project,
  type Tower,
  TREES,
  treeOf,
} from "./tower.ts";
import { saidIn, setTimes, timesOf, wordsOf } from "./words.ts";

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
    # test: npm test           # プロジェクト自身のテスト
    # check: npx quintael check   # 決まりの検査。無ければ ael check
    # シナリオを流すコマンド。CUPOLA_FEATURES のシナリオを CUPOLA_PLACE の場所に流し、
    # Cucumber の JSON を CUPOLA_REPORT に書く
    # scenarios: npx cucumber-js "$CUPOLA_FEATURES" --format json:"$CUPOLA_REPORT"
`;
const HOOK = "npx cupola hear --hook";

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
  if (!JSON.stringify(settings.hooks ?? {}).includes("cupola hear")) {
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
  const samples = ["case.md", "epic.md", "handover.feature", "decision.k"].map(
    (f) => `## 見本: ${f}\n\n\`\`\`\`\n${at(`samples/${f}`).trim()}\n\`\`\`\`\n`,
  );
  return `${at("README.md").replace(/\]\((samples\/|decided|formats)[^)]*\)/g, "]").replace(/\[([^\]]+)\](?!\()/g, (all, x) => (/\.(md|feature|k|ts)$/.test(x) ? x : all))}\n${samples.join("\n")}`;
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
  if (kind === "try") return;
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
  const type = join(at, ".ael/ext/decided.k");
  if (!existsSync(type)) {
    mkdirSync(dirname(type), { recursive: true });
    copyFileSync(join(PACKAGE, "shared/decided.k"), type);
  }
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
  const l = look(t, epic);
  const fresh = !existsSync(tree);
  if (fresh) addTree(t, t.root, tree, ["--detach", branchOf(epic)]);
  for (const s of l.sides) openProject(t, epic, s.project, "try", fresh, say);
  say("プロトタイプの置き場所（捨てるので、コミットしない）:");
  for (const s of l.sides) say(`  ${s.project.name}: ${placeOf(t, tree, s.project)}`);
  say(`合意を書く場所: ${epicFile(l.tree, epic, "handover.feature")}`);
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
  const file = epicFile(treeOf(t, epic, "epic"), epic, "handover.feature");
  if (!existsSync(file)) throw new Stop(`先に、触って決まったことを書いてください: ${file}`);
  const text = readFileSync(file, "utf8");
  const h = parseHandover(text.replace(/^\s*合意[:：].*$/m, ""));
  if (h.errors.length) throw new Stop(h.errors.join("\n"));
  writeFileSync(file, withAgreement(text, words, markOf(h.value)));
  setTimes(t, epic, { ...(times.opened ? { opened: times.opened } : {}), agreed: new Date().toISOString() });
  say(`合意を書きました: 「${words}」`);
}

/** `after` より後の発言だけを数える。前の合意やマージの言葉は、使い回せない。 */
function mustHaveSaid(t: Tower, words: string, after?: string): void {
  const all = wordsOf(t);
  if (saidIn(all, words, after)) return;
  if (saidIn(all, words)) throw new Stop(`「${words}」は、今の中身を見る前の言葉です。今のものを触ってもらってから、もう一度聞いてください`);
  throw new Stop(`「${words}」が、人の発言に見つかりません。本人の言葉をそのまま引用してください（最近の発言は cupola words）`);
}

// ---- 組み込む

/** 題名にする。長ければ、区切りの良い所まで。 */
const shorten = (s: string) => {
  const one = s.split("。")[0]!;
  return one.length <= 24 ? one : (one.split("、")[0] ?? one).slice(0, 24);
};

/** 引き継ぎテキストの、タグの付いたシナリオを features へ、id の付いた決定を AEL へ写す。考える所は無いので機械でする。 */
export function weave(t: Tower, epic: string, say: Say): void {
  const l = look(t, epic);
  if (!l.handover?.agreement) throw new Stop("先に、触って合意してください");
  const dir = join(l.tree, FEATURES);
  mkdirSync(dir, { recursive: true });
  const text = readFileSync(epicFile(l.tree, epic, "handover.feature"), "utf8").split("\n");
  const rules = new Map(l.sides.flatMap((s) => s.now.rules.map((r) => [r.id, r])));
  const same = (name: string) => featuresIn(l.tree).find((s) => plain(s.name) === plain(name));
  const replace = (at: { file: string; lines: [number, number] }, block: string[]) => {
    const lines = readFileSync(join(dir, at.file), "utf8").split("\n");
    lines.splice(at.lines[0] - 1, at.lines[1] - at.lines[0] + 1, ...block);
    writeFileSync(join(dir, at.file), `${lines.join("\n").trimEnd()}\n`);
  };
  const bare = l.handover.scenarios.filter((s) => !s.tags.some((x) => rules.has(x)));
  if (bare.length)
    throw new Stop(`まだ何も写していません。先に、AEL に決まりを書き、これらのシナリオに決まりのタグ（@決まりの id）を付けてください: ${bare.map((s) => `「${s.name}」`).join("")}`);
  const governed = new Set<string>();
  for (const s of l.handover.scenarios) {
    const tags = s.tags.filter((x) => rules.has(x));
    for (const x of tags) governed.add(x);
    const kept = same(s.name);
    const block = [...text.slice(s.lines[0] - 1, s.lines[1]).join("\n").trimEnd().split("\n"), ""];
    if (kept) replace(kept, block);
    else {
      const file = featuresIn(l.tree).find((f) => f.tags.includes(tags[0]!))?.file ?? `${tags[0]}.feature`;
      const now = existsSync(join(dir, file)) ? readFileSync(join(dir, file), "utf8").trimEnd() : `# language: ja\n機能: ${rules.get(tags[0]!)!.title}`;
      writeFileSync(join(dir, file), `${now}\n\n${block.join("\n")}`);
      say(`写しました: シナリオ「${s.name}」 → ${file}`);
    }
  }
  for (const name of l.handover.goneScenarios) {
    const kept = same(name);
    if (kept) {
      replace(kept, []);
      say(`消しました: シナリオ「${name}」`);
    }
  }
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
    rationale = ${kcl(i.by === "人" ? "理由は聞いていない。" : i.because)}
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
  if (STAGES.indexOf(l.stage) < STAGES.indexOf("作り直す")) throw new Stop(report(l).join("\n"));
  throwAway(t, epic, "try");
  const h = epicFile(l.tree, epic, "handover.feature");
  const used = new Set(l.handover?.scenarios.flatMap((s) => l.features.find((f) => f.name === s.name)?.tags ?? []) ?? []);
  say(`# ${l.epic.title} を作る

プロトタイプは捨てました。ここに書いてあることだけを見て、今のコードから作ってください。

## 場所
${l.sides.map((s) => `- ${s.project.name}: ${s.dir}`).join("\n")}

## 範囲
${l.epic.does.map((i) => `- する: ${i.text}`).join("\n")}
${l.epic.doesNot.map((i) => `- しない: ${i.text}`).join("\n")}
`);
  const told = new Set(l.handover ? [...l.handover.requirements, ...l.handover.looks, ...l.handover.decisions].map((i) => i.to) : []);
  if (l.handover) say(`## 合意したこと（${h}）\n\n${readFileSync(h, "utf8").trim()}\n`);
  for (const s of l.sides) {
    say(`## ${s.project.name} の決まりと、前からある決定\n`);
    for (const r of s.now.rules.filter((r) => used.has(r.id))) say(`- ${r.id}: ${r.text.split("\n").slice(1).join(" ")}`);
    for (const d of s.now.decisions.filter((d) => d.rules.some((r) => used.has(r)) && !told.has(d.id))) say(`- 決定 [${d.by ?? "?"}] ${d.id}: ${d.statement}`);
    say(`\nこの決まりを使う場所。場所ごとに、そこの決まりのシナリオを cupola test が流す:\n`);
    for (const turn of turnsOf(l.tower, [s], l.features).filter((x) => x.scenarios.some((c) => c.tags.some((g) => used.has(g))))) {
      const p = s.now.places.find((p) => p.id === turn.place)!;
      say(`- ${p.id}「${p.title}」${p.anchors.join("、") || "（まだコードが無い。作ったら impl.Bind で code をつなぐ）"}`);
      say(`  ${p.rules.join("、")}（シナリオ ${turn.scenarios.length} 件）`);
    }
    say(`\n- 今ある部品を探す: cupola where <言葉>\n- 直す前にファイルの決まりを見る: ael contract <ファイル>`);
    say(`- シナリオを流すコマンド: ${s.project.scenarios ?? "まだ無い。仕組みを作り、.cupola/config.yaml の scenarios に書く"}`);
    if (s.project.test) say(`- テスト: ${s.project.test}`);
    say("");
  }
  say(readFileSync(join(PACKAGE, "skills/cupola/maker.md"), "utf8").trim());
}

// ---- 確かめる

export function report(l: Look): string[] {
  const step = STAGES.indexOf(l.stage) + 1;
  return [
    `${l.name}「${l.epic.title}」 段 ${step}/5: ${l.stage}${l.todo.length ? "" : "（直す所はありません。人に触ってもらい、よければ cupola merge）"}`,
    ...l.todo.map((x) => `✗ ${x}`),
    ...l.tell.map((x) => `・${x}`),
  ];
}

export function status(t: Tower, say: Say): void {
  const open = openEpics(t);
  for (const e of open) for (const line of report(look(t, e))) say(line);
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
  const ok = runAll(l.tower, l.tree, l.sides, logOf(t, epic), say);
  remember(l.tower, epic, l.sides, ok);
  const times = timesOf(t, epic);
  if (ok && !times.passed) setTimes(t, epic, { ...times, passed: new Date().toISOString() });
  return ok;
}
const logOf = (t: Tower, name: string) => join(t.store, "runs", `${name}.log`);

/** エピックと関係なく、今いるチェックアウトの全部のプロジェクトで流す。CI で使う。 */
export function testAll(t: Tower, say: Say): boolean {
  const sides = t.projects.map((project) => {
    const dir = placeOf(t, t.here, project);
    return { project, dir, now: readModel(dir) };
  });
  return runAll(t, t.here, sides, logOf(t, "all"), say);
}

// ---- 届ける

export function merge(t: Tower, epic: string, words: string, say: Say): void {
  const times = timesOf(t, epic);
  mustHaveSaid(t, words, times.passed ?? times.agreed ?? times.opened);
  const l = look(t, epic);
  if (l.stage !== "仕上げる" || l.todo.length) throw new Stop(report(l).join("\n"));
  const branch = branchOf(epic);
  const repos = new Map([[t.root, { at: l.tree, base: t.base }]]);
  for (const s of l.sides) if (!isOurs(t, s.project)) repos.set(homeOf(t, s.project), { at: s.dir, base: s.project.base });
  for (const [home, { at, base }] of repos) {
    if (git(at, "status", "--porcelain")) throw new Stop(`コミットしていない変更があります: ${at}`);
    if (!gitOk(at, "merge-base", "--is-ancestor", base, "HEAD"))
      throw new Stop(`${base} が先へ進んでいます。${at} に ${base} をマージし、cupola test を通してください`);
    if (git(home, "branch", "--show-current") !== base) throw new Stop(`${home} を ${base} にしてください`);
    if (git(home, "status", "--porcelain", "--untracked-files=no")) throw new Stop(`${home} にコミットしていない変更があります`);
  }
  const agreed = l.handover?.agreement?.words;
  for (const [home, { base }] of repos) {
    if (gitOk(home, "merge-base", "--is-ancestor", branch, base)) continue;
    git(home, "merge", "--no-ff", "-q", "-m", `${l.epic.title}\n\nケース: ${l.epic.case}${agreed ? `\n触った時: 「${agreed}」` : ""}\nマージ: 「${words}」`, branch);
    say(`マージしました: ${home} の ${base}`);
  }
  throwAway(t, epic, "try");
  throwAway(t, epic, "epic");
  for (const home of repos.keys()) if (hasBranch(home, branch)) git(home, "branch", "-d", branch);
}

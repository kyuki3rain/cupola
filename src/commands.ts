import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { type Case, type Cases, isCaseId, type Pull, Refused, titleIn } from "./adapters.ts";
import { labelOf, MODELS, prepare, readModel } from "./ael.ts";
import { caseDir, casesOf, type Desk, deskOf, hasLanded, isIn, isWithin, LOCAL, localCases, solvedAt } from "./desks.ts";
import { doubled, type Look, epicFile, linkGaps, look, type Repo, reposOf, seenIn, type Side, STAGES } from "./epic.ts";
import { linesOf, markOf, parseHandover, type Scenario, isTouched, titleOf, withAgreement, withoutAgreement } from "./formats.ts";
import { git, gitOk, run, shell, Stop, tail } from "./run.ts";
import { contractGaps } from "./contracts.ts";
import { quintael, setUp } from "./quintael.ts";
import { askRead, mustBeWhole } from "./proof.ts";
import { changeOf, digest, dutiesIn, dutiesOf, PINS, remember, runAll } from "./tests.ts";
import {
  addTree,
  branchOf,
  forkOf,
  hasBranch,
  hidePins,
  lay,
  pinned,
  homeOf,
  isOpen,
  isThere,
  isOurs,
  notOurs,
  openEpics,
  pin,
  placeOf,
  type Project,
  settle,
  type Tower,
  TREES,
  treeOf,
} from "./tower.ts";
import { isGo, isNo, saidIn, setTimes, timesOf, type Word, wordsOf } from "./words.ts";

const PACKAGE = fileURLToPath(new URL("..", import.meta.url));
type Say = (line: string) => void;

// ---- 始める

const CONFIG = `# Cupola 0.5
base: main
# cases: github                # ケースの置き場所。書かなければ local（.cupola/cases/ のファイル）
# pulls: github                # PR の置き場所。書かなければ local（PR を作らず、手元でマージする）
projects:
  app:
    path: .                    # submodule（git submodule add で置いたもの）なら、そのフォルダ
    # base: main               # このプロジェクトだけベースブランチが違う時
    # setup: npm ci            # ワークツリーを作った後に一度動かす
    # 全部のテスト。結果を JUnit XML か go test -json で "$CUPOLA_REPORT" に書く
    # test: node --test --test-reporter=junit --test-reporter-destination="$CUPOLA_REPORT"
    # timeout: 1800            # テストを待つ上限の秒数。書かなければ30分で、cupola break の時は前にかかった時間の5倍（短くても1分）
    # check: npm run lint      # テストのほかに、このプロジェクトで通す検査（要件とモデルの検査は、書かなくても動く）
    # pulls: local             # このプロジェクトだけ PR の置き場所が違う時
    # by: bessemer             # 自分の進め方を持つ道具で変えるプロジェクト。Cupola は見て、テストを流すだけ
`;
// npx は使わない。入っていない時に、npm にある同じ名前の別のものが動く。
const HOOK =
  'PATH="$PATH:$CLAUDE_PROJECT_DIR/node_modules/.bin"; if command -v cupola >/dev/null; then cupola hear --hook; fi';

export function init(cwd: string, say: Say): void {
  const root = git(cwd, "rev-parse", "--show-toplevel");
  const fresh = !existsSync(join(root, ".cupola/config.yaml"));
  const put = (path: string, text: string) => {
    if (existsSync(join(root, path))) return;
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
    say(`作りました: ${path}`);
  };
  put(".cupola/config.yaml", CONFIG);
  put(".cupola/.gitignore", "worktrees/\n");
  for (const line of setUp(root)) say(line);
  for (const f of prepare(root)) say(`入れました: ${f}`);
  // 一度も記録していなければ、ここで記録する。並んで進むエピックが、同じファイルをそれぞれ作らないように。
  const { ok, out } = quintael(root, root, existsSync(join(root, PINS)) ? "check" : "pin");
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
  if (!ok) say(`要件とモデルに、直す所があります。直るまで、エピックは先へ進みません（もう一度見るには cupola quintael check）\n${out}`);
  say(`次: ${fresh ? ".cupola/config.yaml の projects を書いて、" : ""}コミットしてください`);
}

/** 共通フォーマットの説明に、見本を付けたもの。 */
function formats(): string {
  const at = (f: string) => readFileSync(join(PACKAGE, "shared", f), "utf8");
  const samples = ["case.md", "epic.md", "handover.md", "model.k", "scenarios.k", "tests.k", "decisions.k"].map(
    (f) => `## 見本: ${f}\n\n\`\`\`\`\n${at(`samples/${f}`).trim()}\n\`\`\`\`\n`,
  );
  return `${at("README.md").replace(/\]\((samples\/|decided|scenario|formats|adapters)[^)]*\)/g, "]").replace(/\[([^\]]+)\](?!\()/g, (all, x) => (/\.(md|k|ts)$/.test(x) ? x : all))}\n${samples.join("\n")}`;
}

// ---- ケースとエピック

export function addCase(t: Tower, text: string, say: Say): void {
  if (!titleIn(text)) throw new Stop("ケースの1行目は「# 題名」にしてください");
  const c = casesOf(t).add(text);
  say(`ケース ${c.id} を置きました: ${c.url ?? `.cupola/cases/${c.id}.md`}`);
}

export function showCase(t: Tower, id: string, say: Say): void {
  const c = casesOf(t).read(id);
  say(`${c.text.trim()}\n`);
  for (const m of c.comments ?? []) say(`--- ${m.by} ${m.at.slice(0, 10)}\n${m.text.trim()}\n`);
  say(`（${c.url ?? `.cupola/cases/${id}.md`}${c.open ? "" : "、閉じています"}）`);
}

/** 手元のケースを、設定した置き場所へ移す。番号は移した先のものになり、進んでいるエピックの行も書き直す。 */
export function moveCase(t: Tower, id: string, say: Say): void {
  if (t.cases === LOCAL) throw new Stop("移す先がありません。.cupola/config.yaml の cases に置き場所を書いてください");
  const { text, open } = localCases(t).read(id);
  if (!open) throw new Stop(`ケース ${id} はもう解決しています`);
  const line = new RegExp(`^- ケース[:：]\\s*${id}\\s*$`, "m");
  // 先に全部読んでおく。置いた後で止まると、やり直した時に二つになる。
  const epics = openEpics(t).map((epic) => ({ epic, tree: treeOf(t, epic, "epic") }));
  const docs = epics.map(({ epic, tree }) => ({ epic, file: epicFile(tree, epic, "epic.md") })).filter((d) => existsSync(d.file)).map((d) => ({ ...d, now: readFileSync(d.file, "utf8") }));
  const to = casesOf(t).add(text);
  say(`ケース ${id} を ${to.id} に移しました: ${to.url}`);
  for (const { epic, file, now } of docs.filter((d) => line.test(d.now))) {
    writeFileSync(file, now.replace(line, `- ケース: ${to.id} ${to.url}`));
    say(`エピック ${epic} のケースを書き直しました（名前はそのまま）`);
  }
  for (const tree of [t.root, ...epics.map((e) => e.tree)]) {
    const at = join(caseDir(tree), `${id}.md`);
    if (!existsSync(at)) continue;
    const kept = gitOk(tree, "ls-files", "--error-unmatch", at);
    rmSync(at);
    if (kept) say(`消したファイルをコミットしてください: ${at}`);
  }
}

/** プロジェクトを、そのワークツリーで使えるようにする。もうあれば何もしない。`fresh` は、監視塔のワークツリーを今作ったか。 */
function openProject(t: Tower, epic: string, p: Project, kind: "epic" | "try", fresh: boolean, say: Say): void {
  const tree = treeOf(t, epic, kind);
  const at = placeOf(t, tree, p);
  const made = isOurs(t, p) ? fresh : kind === "try" ? !isThere(t, tree, p) : !isOpen(t, tree, p);
  if (made && !isOurs(t, p)) {
    settle(t, p);
    const repo = homeOf(t, p);
    const branch = branchOf(epic);
    if (isThere(t, tree, p)) git(repo, "worktree", "remove", at);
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

export function openEpic(t: Tower, number: string, short: string | undefined, names: string[], say: Say): void {
  const known = [...new Set([...openEpics(t), ...(git(t.root, "branch", "--format=%(refname:short)", "--list", "epic/*").match(/(?<=^epic\/).+/gm) ?? [])])];
  // 番号かエピックの名前の後にプロジェクトの名前だけが続けば、今あるエピックに対象を足す。
  const adds = short === undefined || t.projects.some((p) => p.name === short);
  const olds = known.filter((e) => e === number || e === `${number}-${short}` || (adds && e.startsWith(`${number}-`)));
  if (olds.length > 1) throw new Stop(`どのエピックですか: ${olds.join("、")}`);
  const old = olds[0];
  if (!old && !(isCaseId(number) && /^[a-z0-9-]+$/.test(short ?? "")))
    throw new Stop("cupola epic <ケースの番号> <短い名前（英小文字とハイフン）> [プロジェクト…]");
  const epic = old ?? `${number}-${short}`;
  const wanted = old && short && old !== `${number}-${short}` ? [short, ...names] : names;
  const tree = treeOf(t, epic, "epic");
  const doc = epicFile(tree, epic, "epic.md");
  const branch = branchOf(epic);
  const inBranch = `${branch}:.cupola/epics/${epic}/epic.md`;
  // 開けないと分かっているものは、枝とワークツリーを作る前に止める。
  if (!old && hasLanded(t, epic)) throw new Stop(`${epic} はもうマージ済みです。次のエピックには、別の短い名前を付けてください`);
  const before = existsSync(doc) ? readFileSync(doc, "utf8") : gitOk(t.root, "cat-file", "-e", inBranch) ? git(t.root, "show", inBranch) : "";
  const written = (/^- 対象[:：]\s*(.*)$/m.exec(before)?.[1] ?? "").split(/[,、\s]+/);
  const targets = [...new Set([...written, ...wanted, ...(t.projects.length === 1 ? [t.projects[0]!.name] : [])])].filter(Boolean);
  const projects = targets.map((n) => {
    const p = t.projects.find((x) => x.name === n);
    if (!p) throw new Stop(`${n} は .cupola/config.yaml の projects にありません`);
    return p;
  });
  if (projects.length === 0) throw new Stop(`どのプロジェクトですか: ${t.projects.map((p) => p.name).join("、")}`);
  const driven = projects.find((p) => p.by);
  if (driven) throw new Stop(notOurs(driven));
  const id = number === epic ? (/^([A-Za-z]+-)?\d+(?=-)/.exec(epic)?.[0] ?? epic.split("-")[0]!) : number;
  const told = before ? undefined : casesOf(t).read(id);
  const fresh = !existsSync(tree);
  if (fresh) addTree(t, t.root, tree, hasBranch(t.root, branch) ? [branch] : ["-b", branch, t.base]);
  hidePins(t, tree);
  if (told && !told.url && !existsSync(join(caseDir(tree), `${id}.md`))) {
    const loose = join(caseDir(t.root), `${id}.md`);
    mkdirSync(caseDir(tree), { recursive: true });
    copyFileSync(loose, join(caseDir(tree), `${id}.md`));
    // まだコミットしていないケースは、エピックと一緒に届く。
    if (!gitOk(t.root, "ls-files", "--error-unmatch", loose)) rmSync(loose);
  }
  if (!before) {
    mkdirSync(dirname(doc), { recursive: true });
    writeFileSync(
      doc,
      `# \n\n- ケース: ${id}${told?.url ? ` ${told.url}` : ""}\n${t.projects.length > 1 ? `- 対象: ${targets.join(", ")}\n` : ""}- モデル: かかる\n\n## すること\n\n\n## しないこと\n\n`,
    );
  } else if (targets.some((n) => !written.includes(n)) && t.projects.length > 1)
    writeFileSync(doc, before.replace(/^- 対象[:：].*$/m, `- 対象: ${targets.join(", ")}`));
  for (const p of projects) openProject(t, epic, p, "epic", fresh, say);
  if (!before || !timesOf(t, epic).opened) setTimes(t, epic, { opened: new Date().toISOString() });
  say(`エピック ${epic}: ${tree}`);
  for (const p of projects) if (placeOf(t, tree, p) !== tree) say(`  ${p.name}: ${placeOf(t, tree, p)}`);
}

// ---- 触る

export function tryOut(t: Tower, epic: string, say: Say): void {
  const tree = treeOf(t, epic, "try");
  const l = look(t, epic);
  const fresh = !existsSync(tree);
  if (fresh) addTree(t, t.root, tree, ["--detach", branchOf(epic)]);
  hidePins(t, tree);
  for (const s of l.sides) openProject(t, epic, s.project, "try", fresh, say);
  say("プロトタイプの置き場所（捨てるので、コミットしない）:");
  for (const s of l.sides) say(`  ${s.project.name}: ${placeOf(t, tree, s.project)}`);
  say(`合意を書く場所: ${epicFile(l.tree, epic, "handover.md")}`);
  say(`シナリオを書く場所: ${join(l.tree, MODELS, "<モデル>/scenarios.k")}`);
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
  const { moves } = look(t, epic);
  if (!moves.some(isTouched)) throw new Stop(`触ったシナリオがありません。${MODELS}/<モデル>/scenarios.k に書いてください`);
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
/** 引き継ぎテキストの、id の付いた決定を AEL へ写す。考える所は無いので機械でする。 */
export function weave(t: Tower, epic: string, say: Say): void {
  const l = look(t, epic);
  if (!l.handover || (l.epic.prototype && !l.handover.agreement)) throw new Stop(l.epic.prototype ? "先に、触って合意してください" : "先に handover.md を書いてください");
  const rules = new Map(l.now.rules.map((r) => [r.id, r]));
  const twice = doubled(l.handover, rules);
  if (twice.length) throw new Stop(`まだ何も写していません。\n${twice.join("\n")}`);
  const keeps = [...new Set(l.moves.flatMap((m) => m.is?.keeps ?? []))];
  // 効く決まりが書いてなければ、このエピックで足したか変えた決まり。決まりを変えていなければ、シナリオが守る決まり。
  const moved = keeps.filter((id) => l.before.rules.find((x) => x.id === id)?.text !== rules.get(id)?.text);
  if (keeps.length === 0) throw new Stop("まだ何も写していません。先に、AEL に決まりを書き、シナリオの keeps に守る決まりを書いてください");
  const kcl = (s: string) => JSON.stringify(s).replace(/\$/g, "$$$$");
  for (const i of [...l.handover.decisions, ...l.handover.looks, ...l.handover.requirements]) {
    if (!i.to || i.to === "なし" || rules.has(i.to)) continue;
    if (!/^[a-z][a-z0-9_]*$/.test(i.to)) throw new Stop(`決定の id は英小文字と _ で書いてください: ${i.to}`);
    if (l.now.decisions.some((d) => d.id === i.to)) continue;
    const over = i.over ?? (moved.length ? moved : keeps);
    for (const x of over) if (!rules.has(x)) throw new Stop(`決定 ${i.to} が効く決まり ${x} がモデルにありません`);
    // 決まりの持ち主の隣に置く。
    const file = join(MODELS, rules.get(over[0]!)!.owner, "decisions.k");
    const now = existsSync(join(l.tree, file)) ? readFileSync(join(l.tree, file), "utf8") : "import ael.ref\nimport ext.decided\n";
    writeFileSync(
      join(l.tree, file),
      `${now.trimEnd()}\n\ndecided.Decided(${kcl(i.to)}) {
    title = ${kcl(i.text.split("。")[0]!)}
    statement = ${kcl(i.text)}
    rationale = ${kcl(i.by === "人" ? (i.why ?? "理由は聞いていない。") : i.because)}
    by = ${kcl(i.by)}${i.by === "人" ? `\n    words = ${kcl(i.because)}` : ""}
    governs = [${over.map((g) => `ref.${rules.get(g)!.kind}(${kcl(g)})`).join(", ")}]
}\n`,
    );
    say(`写しました: 決定 ${i.to} → ${file}`);
  }
  for (const line of report(look(t, epic))) say(line);
}

// ---- 作り直す

/** シナリオとテストをつなぐファイル。場所のあるモデルの隣。 */
const tied = (l: Look, s: Side) => [...new Set(s.now.places.map((p) => join(l.tree, MODELS, p.owner, "tests.k")))];
export function build(t: Tower, epic: string, say: Say): void {
  const l = look(t, epic);
  if (!l.epic.model) throw new Stop("モデル: かからない の時は、エピックのワークツリーで直接直します（build.md の「仕上げる」へ）");
  if (STAGES.indexOf(l.stage) < STAGES.indexOf("作り直す")) throw new Stop(report(l).join("\n"));
  const open = settled(t, l, "pin", say);
  if (open.length) throw new Stop(open.join("\n"));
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
    say(`## ${s.project.name}\n\n### シナリオ\n`);
    for (const x of new Set(mine.map((d) => d.scenario))) say(`${sceneOf(x)}\n`);
    for (const m of l.moves) if (!m.is && dutiesIn(s.before).some((d) => d.scenario.id === m.id)) say(`なくなる: ${m.id} ${m.was!.title}\n`);
    say("### 決まりと、前からある決定\n");
    for (const r of s.now.rules.filter((r) => used.has(r.id))) say(`- ${r.id}: ${r.text.split("\n").slice(1).join(" ")}`);
    const still = new Set(s.now.places.filter((p) => mine.some((d) => d.place === p.id)).flatMap((p) => p.rules));
    for (const r of s.now.rules.filter((r) => still.has(r.id) && !used.has(r.id))) say(`- 同じ場所の、変えない決まり ${r.id}: ${r.text.split("\n").slice(1).join(" ")}`);
    for (const d of s.now.decisions.filter((d) => d.rules.some((r) => used.has(r)) && !told.has(d.id))) say(`- 決定 [${d.by ?? "?"}] ${d.id}: ${d.statement}`);
    for (const c of s.now.contracts.filter((c) => c.rules.some((r) => used.has(r) || still.has(r)) || JSON.stringify(c) !== JSON.stringify(s.before.contracts.find((x) => x.id === c.id))))
      say(`- モデルの間の約束 ${c.id}（${[c.gives.length ? `${c.gives.join("、")} が受け持つ` : "", c.uses.length ? `${c.uses.join("、")} が使う` : ""].filter(Boolean).join("、") || "外の相手"}）: ${c.text.split("\n").slice(1).join(" ")}${c.rules.length ? `（守る決まり: ${c.rules.join("、")}）` : ""}`);
    say("\n### 場所と、そこで確かめるシナリオ\n");
    for (const p of s.now.places.filter((p) => mine.some((d) => d.place === p.id))) {
      const here = duties.filter((d) => d.place === p.id);
      say(`- ${p.id}「${p.title}」${p.anchors.join("、") || "（まだコードが無い。作ったら impl.Bind で code をつなぐ）"}`);
      say(`  テストが要る: ${here.filter((d) => d.tests.length === 0).map((d) => d.scenario.id).join("、") || "なし"}`);
      const old = here.filter((d) => d.tests.length && moved.has(d.scenario.id));
      if (old.length) say(`  文が変わったので、つないであるテストも直す: ${old.map((d) => `${d.scenario.id}（${d.tests.map(labelOf).join("、")}）`).join("、")}`);
    }
    say(`\n- 今ある部品を探す: cupola where <言葉>\n- 直す前にファイルの決まりを見る: cupola ael contract ${s.prefix}<ファイル>`);
    say(`- テストのつなぎを書く場所: ${tied(l, s).join("、")}（ファイルの道は ${s.prefix || "監視塔の一番上"} から）`);
    say(`- テスト: ${s.project.test ?? "まだコマンドが無い。.cupola/config.yaml の test に書く"}\n`);
  }
  say(guide("maker.md"));
}
/** 動いている Cupola の版と、ビルドした時のコミット。 */
export function version(): string {
  const at = join(PACKAGE, "dist/commit");
  const commit = existsSync(at) ? readFileSync(at, "utf8").trim() : "";
  return `cupola ${JSON.parse(readFileSync(join(PACKAGE, "package.json"), "utf8")).version}${commit ? ` (${commit})` : ""}`;
}
const guide = (f: string) => readFileSync(join(PACKAGE, "skills/cupola", f), "utf8").trim();
const sceneOf = (s: Scenario) => `${s.id === s.title ? "" : `${s.id}: `}${s.title}${s.deep ? "（AI が足した）" : ""}\n${linesOf(s).map((x) => `  ${x}`).join("\n")}`;

/** 今のシナリオを、人が読める形で出す。言葉があれば、それを含むものだけ。 */
export function scenarios(t: Tower, words: string[], say: Say): void {
  const hit = readModel(t.here).scenarios.map(sceneOf).filter((x) => words.every((w) => x.includes(w)));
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

/** 要件とモデルを Quintael で見る。`pin` は、通ったらその中身を記録する。返すのは、通らない訳。 */
function settled(t: Tower, l: Look, how: "check" | "pin", say: Say): string[] {
  lay(t, l.tree);
  const { ok, out } = quintael(t.root, l.tree, how);
  if (!ok) return [how === "check" ? "要件とモデルが、記録したものと違うか、通りません（cupola check）" : `要件とモデルが通りません\n${out}`];
  if (how === "pin") {
    const [seen = "", recorded = ""] = out.split("\n\n");
    for (const line of seen.split("\n").filter((x) => /^✓/.test(x))) say(line);
    if (recorded.includes("\n")) say(recorded);
  }
  return [];
}
/** `look` に、Quintael の見た所を足す。 */
function examine(t: Tower, epic: string, how: "check" | "pin", say: Say): Look {
  const l = look(t, epic);
  if (hasLanded(t, epic) || STAGES.indexOf(l.stage) < STAGES.indexOf("深掘りする") || (how === "check" && l.todo.length)) return l;
  const todo = [...settled(t, l, how, say), ...l.todo];
  const loose = how === "pin" && l.stage === "仕上げる" && !l.todo.some((x) => x.includes(PINS)) && git(l.tree, "status", "--porcelain", "--", PINS);
  return { ...l, todo: loose ? [...todo, `記録（${PINS}）をコミットしてください`] : todo };
}

export function status(t: Tower, say: Say): void {
  const open = openEpics(t);
  const taken = new Set<string>();
  for (const e of open) {
    const l = examine(t, e, "check", say);
    taken.add(l.epic.caseUrl ?? l.epic.case);
    for (const line of progress(t, e, l).lines) say(line);
    say(`  場所: ${treeOf(t, e, "epic")}`);
  }
  const waits = (from: Cases) => from.list().filter((c) => !taken.has(c.url ?? c.id));
  const left = t.cases === LOCAL ? [] : waits(localCases(t));
  for (const c of left) say(`手元に残っているケース ${c.id}「${c.title}」 cupola case move ${c.id} で移せます`);
  let waiting: Case[];
  try {
    waiting = waits(casesOf(t));
  } catch (e) {
    if (!(e instanceof Refused)) throw e;
    return say(`ケースの一覧を取れないので、待っているケースは分かりません。${e.message}`);
  }
  const done = solvedAt(t);
  for (const c of waiting)
    say(`ケース ${c.id}「${c.title}」 ${c.url && done.has(c.url) ? "解決するエピックは入っています。終わったなら閉じ、まだなら次のエピックを始めてください" : "まだ始めていません"}${c.url ? `（${c.url}）` : ""}`);
  if (open.length + waiting.length + left.length === 0) say("進んでいるエピックも、待っているケースもありません");
}

export async function test(t: Tower, epic: string, say: Say): Promise<boolean> {
  mustBeWhole(t, epic);
  const l = look(t, epic);
  if (STAGES.indexOf(l.stage) < STAGES.indexOf("作り直す")) throw new Stop(report(l).join("\n"));
  const { ok, ms } = await runAll(l.sides, logOf(t, epic), say);
  remember(l.tower, epic, l.sides, ok, ms);
  const times = timesOf(t, epic);
  const of = shownOf(l);
  if (ok && times.shown?.of !== of) setTimes(t, epic, { ...times, shown: { of, at: new Date().toISOString() } });
  return ok;
}
/** 人に見せる中身の印。コードとモデルの変更と、引き継ぎテキストの要件と見せ方。 */
const shownOf = (l: Look) => digest(changeOf(l.tower, l.sides), l.handover ? markOf(l.handover, l.moves) : "");
const logOf = (t: Tower, name: string) => join(t.store, "runs", `${name}.log`);

/** エピックと関係なく、今いるチェックアウトの全部のプロジェクトで流す。CI で使う。 */
export async function testAll(t: Tower, say: Say): Promise<boolean> {
  const m = readModel(t.here);
  const sides = seenIn(t, t.here, m);
  const { ok } = await runAll(sides, logOf(t, "all"), say);
  const tell: string[] = [];
  if (m.rules.length === 0) tell.push(`モデルがありません（${MODELS}/）。見たのは、テストが通ったかだけです`);
  const { ok: fits, out } = quintael(t.root, t.here, "check", "--all");
  const gaps = [...contractGaps(m, tell), ...linkGaps(t, sides), ...(fits ? [] : [`要件とモデルが通りません\n${out}`])];
  for (const x of gaps) say(`✗ ${x}`);
  for (const x of tell) say(`・${x}`);
  for (const s of sides) {
    const bare = s.now.places.filter((p) => p.id.includes("::") && p.rules.length && !dutiesOf([s]).some((d) => d.place === p.id)).map((p) => p.id);
    if (bare.length) say(`・${s.project.name} の、決まりを使うのにシナリオの無い場所（何も確かめていません）: ${bare.join("、")}`);
  }
  return ok && gaps.length === 0;
}

// ---- 届ける

const tipOf = (r: Repo, epic: string) => git(r.home, "rev-parse", branchOf(epic));
const tipsOf = (t: Tower, epic: string, l: Look) => reposOf(t, l.tree, l.sides).map((r) => tipOf(r, epic));

/** 今どこまで来たかと、次にすること。手元の git だけで見る。 */
function progress(t: Tower, epic: string, l: Look): { lines: string[]; ok: boolean } {
  const head = `${epic}「${l.epic.title}」`;
  const repos = reposOf(t, l.tree, l.sides).map((r) => ({ ...r, in: isIn(r, branchOf(epic)), had: tipOf(r, epic) !== forkOf(r.at, r.base) }));
  if (hasLanded(t, epic) && repos.every((r) => r.in)) return { lines: [`${head} マージ済みです。cupola merge で片付きます（言葉は要りません）`], ok: true };
  const some = repos.filter((r) => r.in && r.had).map((r) => `・もう入ったリポジトリ: ${r.home}`);
  const go = goOn(t, epic, l);
  if (!go) return { lines: [...report(l), ...some], ok: l.todo.length === 0 };
  return { lines: [`${head} 「${go.words}」と言われています。中身を変えずに、もう一度 cupola merge（言葉は要りません）`, ...(go.stuck ?? []).map((x) => `・前に打った時: ${x}`), ...some], ok: true };
}
/** 直す所が無く、人に見せた中身のままか。 */
const isSeen = (t: Tower, epic: string, l: Look) => l.stage === "仕上げる" && l.todo.length === 0 && timesOf(t, epic).shown?.of === shownOf(l);
/** 前に言われた「入れて」が、まだ使えるか。その後で中身が変わるか、止める言葉があれば使えない。 */
function goOn(t: Tower, epic: string, l: Look) {
  const { go } = timesOf(t, epic);
  return go && isSeen(t, epic, l) && go.heads.join() === tipsOf(t, epic, l).join() && !stopped(t, go.at) ? go : undefined;
}
const stopped = (t: Tower, after: string) => wordsOf(t).some((w) => w.at > after && isNo(w.text));

/** `cupola check` の中身。 */
export function check(t: Tower, epic: string, say: Say): boolean {
  const { lines, ok } = progress(t, epic, examine(t, epic, "pin", say));
  for (const line of lines) say(line);
  return ok;
}

type Place = Repo & { desk: Desk };
type Open = Place & { pull: Pull };
/** 枝を送り、リポジトリごとに PR を作る。もうあれば新しくする。いくつもあれば、互いの住所を載せる。 */
function openAll(l: Look, repos: Place[]): Open[] {
  const branch = branchOf(l.name);
  const whole = (f: string) => {
    const at = epicFile(l.tree, l.name, f);
    return existsSync(at) ? readFileSync(at, "utf8").replace(/^# .*\n/, "").trim() : "";
  };
  const text = [whole("epic.md"), whole("handover.md")].filter(Boolean).join("\n\n");
  const open = (r: Place, others: string[]) =>
    r.desk.open({ branch, base: r.base, head: tipOf(r, l.name), title: l.epic.title, body: others.length ? `${text}\n\n一緒に入れる PR: ${others.join(" ")}` : text });
  const urls = repos.map((r) => {
    const p = repos.length > 1 ? r.desk.read({ branch, base: r.base }) : undefined;
    return p?.state === "open" ? p.url : undefined;
  });
  const linked = () => urls.filter((u) => u !== undefined);
  const known = linked().length;
  const once = repos.map((r, n): Open => {
    const pull = open(r, linked().filter((u) => u !== urls[n]));
    urls[n] = pull.url;
    return { ...r, pull };
  });
  return linked().length === known ? once : once.map((r) => ({ ...r, pull: open(r, linked().filter((u) => u !== r.pull.url)) }));
}

/** 捨ててはいけない仕事が、エピックのワークツリーに残っていないか。対象から外したプロジェクトも見る。 */
function keepWork(t: Tower, epic: string, l: Look): void {
  const away = t.projects.filter((p) => !isOurs(t, p) && isThere(t, l.tree, p));
  for (const p of away.filter((p) => !isOpen(t, l.tree, p))) {
    const at = placeOf(t, l.tree, p);
    if (git(at, "status", "--porcelain") || git(at, "rev-parse", "HEAD") !== pinned(t, l.tree, p)) throw new Stop(`対象にしていない ${p.name} を変えています（${at}）。要る変更なら epic.md の「- 対象:」に足して cupola epic で開き直し、要らなければ元に戻してください`);
  }
  for (const at of [l.tree, ...away.filter((p) => isOpen(t, l.tree, p)).map((p) => placeOf(t, l.tree, p))]) {
    const dirty = git(at, "status", "--porcelain", "--ignore-submodules=all");
    if (dirty) throw new Stop(`エピックにコミットしていない変更があります（${at}）\n${dirty}`);
    const on = git(at, "branch", "--show-current");
    if (on !== branchOf(epic)) throw new Stop(`${at} が ${branchOf(epic)} ではなく ${on || "枝の無い所"} にいます。枝に戻し、足したコミットがあれば枝に入れてください`);
  }
}
/** 枝の中身が、ベースブランチに入ったか。相手の側で人が足したコミットと一緒に入った時も分かる。 */
function isLanded(r: Place, epic: string): boolean {
  const branch = branchOf(epic);
  if (isWithin(r.home, r.desk.onto, branch)) return true;
  const p = r.desk.read({ branch, base: r.base });
  if (p?.state !== "merged") return false;
  if (p.head === tipOf(r, epic)) return true;
  run("git", ["fetch", "-q", "origin", p.head], r.home);
  return gitOk(r.home, "merge-base", "--is-ancestor", branch, p.head);
}
/** まだ入っていないリポジトリ。 */
function reposLeft(t: Tower, epic: string, l: Look): Place[] {
  keepWork(t, epic, l);
  const repos = reposOf(t, l.tree, l.sides).map((r) => ({ ...r, desk: deskOf(t, r) }));
  for (const r of repos) r.desk.fetch();
  const left = repos.filter((r) => !isLanded(r, epic));
  for (const r of left) r.desk.sync();
  return left;
}

export function openPulls(t: Tower, epic: string, say: Say): void {
  const l = look(t, epic);
  const open = openAll(l, reposLeft(t, epic, l));
  for (const { pull } of open) if (pull.url) say(`${pull.url}${pull.blocked ? `（${pull.blocked}）` : ""}`);
  if (!open.some((r) => r.pull.url)) throw new Stop(open.length ? "PR を使わない設定です（.cupola/config.yaml の pulls）" : "ベースブランチに入れるものがありません");
}

/** 終わったら true。検査待ちなどで、まだ入れられない時は false。 */
export function merge(t: Tower, epic: string, words: string | undefined, say: Say): boolean {
  let l = look(t, epic);
  const left = reposLeft(t, epic, l);
  if (left.length || !hasLanded(t, epic)) {
    const branch = branchOf(epic);
    l = examine(t, epic, "check", say);
    let go = goOn(t, epic, l);
    if (go && (words ?? go.words) === go.words) {
      const shut = left.find((r) => r.desk.read({ branch, base: r.base })?.state === "closed");
      if (shut) {
        const { go: _, ...rest } = timesOf(t, epic);
        setTimes(t, epic, { ...rest, stopped: new Date().toISOString() });
        throw new Stop(`待っている間に PR が閉じられたので、入れていません（${shut.home}）。入れてよいかを、もう一度人に聞いてください`);
      }
    } else {
      l = agreeToMerge(t, epic, words, l, left);
      go = { words: words!, at: new Date().toISOString(), heads: tipsOf(t, epic, l) };
    }
    const waits = (stuck: string[]) => {
      setTimes(t, epic, { ...timesOf(t, epic), go: { ...go!, stuck } });
      for (const x of stuck) say(`✗ ${x}`);
      return false;
    };
    for (const s of l.sides) settle(t, s.project);
    // 監視塔の CI が新しいコードで流れるように、PR を使うなら、先にエピックの版を指しておく。
    const repos = reposOf(t, l.tree, l.sides).map((r) => ({ ...r, desk: deskOf(t, r) }));
    const hub = left.find((r) => r.home === t.root);
    const point = (to: (s: Side, r: Place) => string) => hub !== undefined && pin(t, l.tree, l.sides.flatMap((s) => repos.filter((r) => r.at === s.dir).map((r) => ({ project: s.project, to: to(s, r) }))));
    const keep = () => setTimes(t, epic, { ...timesOf(t, epic), go: (go = { ...go!, heads: tipsOf(t, epic, l) }) });
    if (hub && hub.pulls !== LOCAL) point((_, r) => (left.some((x) => x.home === r.home) ? tipOf(r, epic) : git(r.home, "rev-parse", r.desk.onto)));
    keep();
    const open = openAll(l, left);
    for (const { pull } of open) if (pull.url) say(`PR: ${pull.url}`);
    // 片方だけ入ると食い違うので、全部入れられるまで待つ。
    const stuck = open.filter((r) => r.pull.blocked);
    if (stuck.length) {
      waits(stuck.map(({ pull, home }) => `まだ入れられません（${pull.url ?? home}）: ${pull.blocked}`));
      say(
        stuck.every((r) => r.pull.wait)
          ? "待てば済みます。入れられるようになったら、もう一度 cupola merge（言葉は要りません）"
          : "訳を片付けてください。中身を変えずに済んだら、もう一度 cupola merge（言葉は要りません）。中身を変えたら、cupola test を通し、もう一度触ってもらってください。承知の上で入れるなら、人が PR の画面で入れれば、cupola merge で片付きます",
      );
      return false;
    }
    const agreed = l.handover?.agreement?.words;
    const message = `${l.epic.title}\n\nケース: ${l.epic.caseUrl ?? l.epic.case}${agreed && agreed !== go.words ? `\n触った時: 「${agreed}」` : ""}\nマージ: 「${go.words}」`;
    // 監視塔は最後。入った版を指してから入れるので、モデルとコードが一緒に変わる。ほかは、断られることのある手元の外から。
    for (let r of [...open].sort((a, b) => Number(a.home === t.root) - Number(b.home === t.root) || Number(a.pulls === LOCAL) - Number(b.pulls === LOCAL))) {
      if (r.home === t.root && point((_, x) => git(x.home, "rev-parse", x.desk.onto))) {
        keep();
        r = openAll(l, [r])[0]!;
        if (r.pull.blocked) return waits([`プロジェクトは入りました。監視塔はまだ入れられません（${r.pull.url ?? r.home}）: ${r.pull.blocked}`]);
      }
      if (r.pull.state !== "merged") r.desk.merge({ branch, base: r.base, head: tipOf(r, epic), message });
      r.desk.fetch();
      if (!isLanded(r, epic)) return waits([`頼みましたが、まだ ${r.base} に入っていません（${r.pull.url ?? r.home}）。入ったら、もう一度 cupola merge（言葉は要りません）`]);
      say(`マージしました: ${r.pull.url ?? r.home} → ${r.base}`);
    }
  }
  const repos = reposOf(t, l.tree, l.sides);
  for (const r of repos)
    try {
      deskOf(t, r).sync();
    } catch (e) {
      if (!(e instanceof Refused)) throw e;
      say(`・入りましたが、手元の ${r.base} はそのままです。${e.message}`);
    }
  throwAway(t, epic, "try");
  throwAway(t, epic, "epic");
  for (const { home } of repos) if (hasBranch(home, branchOf(epic))) git(home, "branch", "-D", branchOf(epic));
  say(`片付けました: ${epic}`);
  closeCase(t, l, say);
  return true;
}

/** 人の言葉でマージしてよいかを確かめ、要れば合意として残す。 */
function agreeToMerge(t: Tower, epic: string, words: string | undefined, l: Look, left: Place[]): Look {
  if (l.stage !== "仕上げる" || l.todo.length) throw new Stop(report(l).join("\n"));
  if (!isSeen(t, epic, l)) throw new Stop("cupola test が通った後で、引き継ぎテキストの要件か見せ方が変わっています。cupola test を通し、もう一度触ってもらってください");
  if (!words) throw new Stop('マージしてよいという、人の言葉が要ります: cupola merge "<人の言葉>"');
  const times = timesOf(t, epic);
  const said = mustHaveSaid(t, words, [times.shown?.at, times.stopped].filter((x) => x !== undefined).sort().at(-1));
  if (!isGo(said.text)) throw new Stop(`「${said.text}」は、マージしてよいとまでは言っていません。「マージして」か「入れて」と言われるまで待ってください`);
  if (stopped(t, said.at)) throw new Stop(`「${said.text}」の後で、入れるのを止める言葉がありました。もう一度聞いてください`);
  // 監視塔がもう入っていれば、言葉はマージの記録にだけ残す。
  if (l.epic.prototype || !l.handover || !left.some((r) => r.home === t.root)) return l;
  // 触るのもマージも一度で済ませる時は、この言葉が合意になる。
  const file = epicFile(l.tree, epic, "handover.md");
  writeFileSync(file, withAgreement(readFileSync(file, "utf8"), words, markOf(l.handover, l.moves)));
  git(l.tree, "add", file);
  if (!gitOk(l.tree, "diff", "--cached", "--quiet")) git(l.tree, "commit", "-qm", `合意: 「${words}」`);
  return look(t, epic);
}

/** マージはもう済んでいるので、閉じられなくても止めない。 */
function closeCase(t: Tower, l: Look, say: Say): void {
  const { case: id, caseUrl, solves, title } = l.epic;
  if (!solves) return say(`ケース ${id} はまだ解決していません。次のエピックを同じケースから始められます`);
  if (!caseUrl) return;
  try {
    if (t.cases === LOCAL) throw new Refused("ケースの置き場所が local になっています");
    // 途中で置き場所を替えていると、同じ番号の別のケースかもしれない。
    const { url } = casesOf(t).read(id);
    if (url !== caseUrl) throw new Refused(`今の置き場所の ${id} は、別のケースです（${url}）`);
    casesOf(t).close(id, `エピック「${title}」（${branchOf(l.name)}）を入れて、解決しました。`);
    say(`ケースを閉じました: ${caseUrl}`);
  } catch (e) {
    if (!(e instanceof Refused)) throw e;
    say(`✗ ケースを閉じられませんでした。手で閉じてください: ${caseUrl}\n${e.message}`);
  }
}

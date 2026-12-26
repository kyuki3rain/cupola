/**
 * シナリオは流さない。AEL の verified_by でシナリオにつないだ普通のテストが、本当に流れて通ったかを見る。
 * つなぎは `impl.Bind(ref.constraint("シナリオ")) { verified_by = [impl.symbol("テスト", "ファイル", "場所の id")] }`。
 */
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, join } from "node:path";
import { bodiesOf, labelOf, type Test, type Told } from "./ael.ts";
import type { Side } from "./epic.ts";
import { borrow, compare, filesIn, HANDOFFS, inboxOf, sayGaps, type Sent, take } from "./handoff.ts";
import { git, run, shell, tail } from "./run.ts";
import { forkOf, type Tower } from "./tower.ts";

type Runnable = Pick<Side, "project" | "dir" | "now">;

/** 一つの場所の、一つのシナリオ。`tests` が空なら、確かめるテストがまだ無い。 */
export interface Duty {
  side: Runnable;
  place: string;
  scenario: Told;
  tests: Test[];
}
/** 決まりで、確かめる場所が決まる。シナリオの only があれば、そこだけ。 */
export const dutiesOf = (sides: Runnable[]): Duty[] =>
  sides.flatMap((side) =>
    side.now.places.flatMap((p) =>
      side.now.scenarios
        .filter((s) => (s.only.length ? s.only.includes(p.id) || s.only.some((o) => p.id.startsWith(`${o}::`)) : s.keeps.some((k) => p.rules.includes(k))))
        .map((scenario) => ({ side, place: p.id, scenario, tests: scenario.tests.filter((t) => t.place === p.id) })),
    ),
  );

// ---- 報告を読む

/** 流れたテスト一つ。 */
export interface Ran {
  /** 外側から内側へ。 */
  path: string[];
  /** ファイル、Go のパッケージ、pytest のモジュール。分からなければ空。 */
  home: string;
  status: "passed" | "failed" | "skipped";
  message: string;
}
const letters = (s: string) => s.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
const ascii = (s: string) => letters(s).replace(/[^a-z0-9]+/g, "");
const unescape = (s: string) =>
  s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>|&(#x?[0-9a-f]+|\w+);/gi, (all, data: string | undefined, e: string | undefined) => {
    if (data !== undefined) return data;
    if (e![0] === "#") return String.fromCodePoint(e![1]!.toLowerCase() === "x" ? Number.parseInt(e!.slice(2), 16) : Number(e!.slice(1)));
    return { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" }[e!] ?? all;
  });

/** JUnit XML か、`go test -json` の行。 */
export function readReport(text: string): Ran[] {
  if (/^\s*\{/.test(text)) {
    const at = new Map<string, Ran>();
    for (const line of text.split("\n")) {
      if (!line.startsWith("{")) continue;
      const e = JSON.parse(line) as { Action: string; Package?: string; Test?: string; Output?: string };
      if (!e.Test) continue;
      const key = `${e.Package} ${e.Test}`;
      const t = at.get(key) ?? { path: e.Test.split("/"), home: e.Package ?? "", status: "failed" as const, message: "" };
      at.set(key, t);
      if (e.Action === "output") t.message += e.Output ?? "";
      else if (e.Action === "pass") t.status = "passed";
      else if (e.Action === "skip") t.status = "skipped";
    }
    return [...at.values()];
  }
  const out: Ran[] = [];
  const suites: string[] = [];
  for (const m of text.matchAll(/<(testsuite|testcase)\b((?:"[^"]*"|'[^']*'|[^>"'])*?)(\/?)>|<\/(testsuite|testcase)>/g)) {
    const [all, open, attrs = "", closed, shut] = m;
    if (shut === "testsuite") suites.pop();
    if (!open) continue;
    const attr = (n: string) => unescape(new RegExp(`\\s${n}=(?:"([^"]*)"|'([^']*)')`).exec(attrs)?.slice(1).find((x) => x !== undefined) ?? "");
    if (open === "testsuite") {
      if (!closed) suites.push(attr("name"));
      continue;
    }
    const from = m.index + all.length;
    const inner = closed ? "" : text.slice(from, text.indexOf("</testcase>", from));
    const bad = /<(failure|error)\b((?:"[^"]*"|'[^']*'|[^>"'])*?)(?:\/>|>([\s\S]*?)<\/\1>)/.exec(inner);
    out.push({
      path: [...suites.filter(Boolean), attr("name")],
      home: attr("file") || attr("classname"),
      status: bad ? "failed" : /<skipped\b/.test(inner) ? "skipped" : "passed",
      message: bad ? unescape(bad[3] || (/\smessage="([^"]*)"/.exec(bad[2] ?? "")?.[1] ?? "")) : "",
    });
  }
  return out;
}

/** 名前の後ろの、引数やパラメーターの印を外す。 */
const bare = (s: string) => s.replace(/\[.*\]$|\s*\(.*\)$/, "");
/** 報告に、どのファイルのテストかが書いてあるか（node:test には無い）。 */
const isPlaced = (r: Ran, file: string) => r.home !== "" && (/\.(go|py)$/.test(file) || (/\.\w+$/.test(r.home) && r.home.includes("/")));
/** そのファイルのテストか。報告に場所が無い道具では、分からないので通す。 */
function isAt(r: Ran, file: string): boolean {
  if (r.home === "") return true;
  const ext = extname(file);
  if (ext === ".go") return dirname(file) === "." || r.home.endsWith(`/${dirname(file)}`);
  if (ext === ".py") return letters(r.home).startsWith(letters(file.slice(0, -3))) || letters(file.slice(0, -3)).endsWith(letters(r.home));
  // ファイルの名前を書く道具（rspec、vitest など）では、それで見分ける。
  return /\.\w+$/.test(r.home) && r.home.includes("/") ? r.home.endsWith(file) || file.endsWith(r.home.replace(/^\.?\//, "")) : true;
}

/** 報告のテストを、その名前で指しているか。`親/子`、引数の印（`[serve]`）、頭の test_ の有り無しは、どれでもよい。 */
function isNamed(r: Ran, title: string): boolean {
  const want = letters(title).replace(/^test/, "");
  const last = r.path.at(-1)!;
  const args = /\[(.*)\]$/.exec(last)?.[1] ?? "";
  const names = [...r.path.map((_, i) => r.path.slice(i).join("/")), bare(last), args, ...args.split("-")];
  return names.some((n) => letters(n).replace(/^test/, "") === want);
}
/** つないだテストに当たる、流れたテスト。 */
export function ranFor(v: Test, body: string, ran: Ran[]): Ran[] {
  const mine = anyFor(v, body, ran);
  return v.title ? mine.filter((r) => isNamed(r, v.title!)) : mine;
}
function anyFor(v: Test, body: string, ran: Ran[]): Ran[] {
  const js = /^\.[cm]?[jt]sx?$/.test(extname(v.file));
  const same = (a: string, b: string) => letters(a) === letters(b) || (js && ascii(a) !== "" && ascii(a) === ascii(b));
  const here = ran.filter((r) => isAt(r, v.file));
  if (v.kind === "symbol") {
    const parts = v.name!.split(/::|\./);
    // Go は、サブテストの結果も親と一緒に見る。
    if (extname(v.file) === ".go") {
      const from = parts.findIndex((p) => here.some((r) => same(r.path[0]!, p)));
      return from < 0 ? [] : here.filter((r) => parts.slice(from).every((p, i) => r.path[i] !== undefined && same(r.path[i]!, p)));
    }
    const mine = here.filter((r) => same(bare(r.path.at(-1)!), parts.at(-1)!) || same(r.path.at(-1)!, parts.at(-1)!));
    const outer = parts.at(-2);
    const close = outer ? mine.filter((r) => letters(r.home).endsWith(letters(outer)) || r.path.slice(0, -1).some((p) => same(p, outer))) : [];
    return close.length ? close : mine;
  }
  // ファイルやしるしでつないだものは、名前が中身に出てくるテスト。
  const name = (r: Ran) => letters(bare(r.path.at(-1)!)).replace(/^test/, "");
  if (v.title) return here;
  const all = letters(body);
  return here.filter((r) => name(r) !== "" && all.includes(name(r)));
}

/** 失敗の訳から、何が違ったかの分かる所だけを残す。 */
function gist(message: string): string {
  const lines = message.replace(/\x1b\[[0-9;]*m/g, "").split("\n").map((l) => l.trimEnd()).filter((l) => l.trim() && !/^=== |^--- /.test(l.trim()));
  const kept = /^(E\s|Traceback)/m.test(message) ? lines.slice(-6) : lines.filter((l) => !/^\s+at /.test(l)).slice(0, 8);
  return kept.map((l) => `\n      ${l}`).join("");
}

/** そのテストの結果。`undefined` は通った。 */
export function verdict(v: Test, body: string, ran: Ran[]): { kind: "none" | "skipped" | "failed"; why: string } | undefined {
  const mine = ranFor(v, body, ran);
  if (mine.length === 0) return { kind: "none", why: "流れていません" };
  const twin = mine.find((r) => !isPlaced(r, v.file) && mine.some((o) => o !== r && o.path.join("\0") === r.path.join("\0")));
  if (twin) return { kind: "none", why: `どれか分かりません。同じ名前「${twin.path.join(" / ")}」のテストが二つ以上流れています。プロジェクトの中で重ならない名前にしてください` };
  const bad = mine.find((r) => r.status === "failed" && !mine.some((o) => o !== r && o.status === "failed" && o.path.length > r.path.length));
  if (bad) return { kind: "failed", why: `落ちました${gist(bad.message)}` };
  const skipped = mine.find((r) => r.status === "skipped");
  return skipped ? { kind: "skipped", why: `飛ばされました（${skipped.path.join(" / ")}）` } : undefined;
}

// ---- 流す

export interface Outcome {
  code: number;
  out: string;
  /** 報告が無ければ undefined。 */
  ran?: Ran[];
  /** ほかのプロジェクトへ渡したデータ。 */
  sent: Map<string, Sent>;
}
/** プロジェクトのテストを流し、CUPOLA_REPORT に出た報告を読む。同じフォルダにいくつ書いてもよい。 */
export function runTests(side: Pick<Runnable, "project" | "dir">): Outcome {
  const tmp = mkdtempSync(join(tmpdir(), "cupola-run-"));
  try {
    const box = (to = "") => join(tmp, "sent", to);
    const to = side.project.sends ?? [];
    for (const t of to) mkdirSync(box(t), { recursive: true });
    mkdirSync(join(tmp, "out"));
    const r = shell(side.project.test!, side.dir, { CUPOLA_REPORT: join(tmp, "out/report"), ...(to.length ? { CUPOLA_SENT: box() } : {}) });
    const files = readdirSync(join(tmp, "out"), { recursive: true, encoding: "utf8", withFileTypes: true }).filter((f) => f.isFile());
    return { ...r, sent: new Map(to.map((t) => [t, filesIn(box(t))])), ...(files.length ? { ran: files.flatMap((f) => readReport(readFileSync(join(f.parentPath, f.name), "utf8"))) } : {}) };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** 渡すデータの相手。`side` が無ければ、エピックの対象の外にいる。 */
export type Reach = (name: string) => { dir: string; now: Runnable["now"]; sends: string[]; side?: Runnable } | undefined;

/**
 * 全部のプロジェクトでテストを流し、場所ごとに、シナリオにつないだテストが通ったかを言う。
 * 渡すデータが変わっていれば、`takes` の時は受ける側の写しを新しくして流し直し、そうでなければ落とす。
 */
export function runAll(sides: Runnable[], reach: Reach, takes: boolean, log: string, say: (line: string) => void): boolean {
  mkdirSync(dirname(log), { recursive: true });
  writeFileSync(log, "");
  let ok = true;
  const fail = (line: string) => {
    ok = false;
    say(`✗ ${line}`);
  };
  const results = new Map<string, Outcome>();
  const go = (side: Runnable) => side.project.test && results.set(side.project.name, runTests(side));
  sides.forEach(go);
  if (takes) {
    // 受け取って流し直すと、その先へ渡すものも変わることがある。
    for (let n = 0; n < sides.length; n++) {
      const fresh = new Set<Runnable>();
      for (const { project } of sides)
        for (const [to, sent] of results.get(project.name)?.sent ?? []) {
          const { side } = reach(to)!;
          const gaps = side ? compare(sent, filesIn(inboxOf(side.dir, project.name))) : [];
          // 落ちたテストは、書くはずのものを書いていないことがある。
          if (!side || gaps.length === 0 || results.get(project.name)!.code !== 0) continue;
          take(side.dir, project.name, gaps);
          for (const g of sayGaps(gaps)) say(`・${project.name} から ${to} へ渡すデータを写しました: ${g}`);
          fresh.add(side);
        }
      if (fresh.size === 0) break;
      fresh.forEach(go);
    }
  }
  for (const side of sides) {
    const name = side.project.name;
    const duties = dutiesOf([side]);
    if (!side.project.test) {
      if (duties.length) fail(`${name}: テストのコマンドがありません（.cupola/config.yaml の test）`);
      continue;
    }
    const r = results.get(name)!;
    appendFileSync(log, `\n# ${name}\n${r.out}\n`);
    if (r.code !== 0) fail(`${name} のテストが失敗しました（${side.project.test}）\n${tail(r.out, 25)}${r.out.trim() ? "" : fallen(r.ran ?? [])}`);
    else say(`✓ ${name} のテスト${r.ran ? `（${r.ran.length} 件）` : ""}`);
    if (duties.length === 0) continue;
    if (!r.ran?.length) {
      fail(`${name}: どのテストが通ったかが分かりません。test のコマンドで、JUnit XML か go test -json の結果を "$CUPOLA_REPORT" に書いてください${side.project.setup ? `（準備がまだなら、${side.dir} で ${side.project.setup}）` : ""}`);
      continue;
    }
    const bodies = bodiesOf(side.dir, side.now.scenarios);
    for (const place of new Set(duties.map((d) => d.place))) {
      const here = duties.filter((d) => d.place === place);
      const none = here.filter((d) => d.tests.length === 0);
      const bad = here.flatMap((d) =>
        d.tests.flatMap((t) => {
          const at = bodies(t);
          const v = at ? verdict(t, at.body, r.ran!) : { why: "見つかりません（ファイルか名前が違います）" };
          return v ? [`「${d.scenario.title}」のテスト ${labelOf(t)} が${v.why}`] : [];
        }),
      );
      if (none.length) fail(`${name} の ${place}: テストの無いシナリオ: ${none.map((d) => d.scenario.id).join("、")}`);
      for (const b of bad) fail(`${name} の ${place}: ${b}`);
      if (none.length + bad.length === 0) say(`✓ ${name} の ${place}: シナリオ ${here.length} 件`);
    }
  }
  for (const side of sides) for (const x of sentGaps(side, results.get(side.project.name), reach)) fail(x);
  if (takes && ok) for (const side of sides) for (const x of unusedData(side, reach)) fail(x);
  if (!ok) say(`出力の全部: ${log}`);
  return ok;
}

/** 出力が空の時に、落ちたテストの名前を言う。 */
const fallen = (ran: Ran[]) =>
  ran.filter((r) => r.status === "failed").slice(0, 5).map((r) => `\n    ${r.path.join(" / ")}${gist(r.message)}`).join("");

/** 渡すデータの足りない所。受ける側の写しと違うもの、同じシナリオが両方にあるのに渡していないもの、誰も使っていないもの。 */
function sentGaps(side: Runnable, r: Outcome | undefined, reach: Reach): string[] {
  const from = side.project.name;
  const inbox = join(side.dir, HANDOFFS);
  const silent = existsSync(inbox) ? readdirSync(inbox).filter((f) => !reach(f)?.sends.includes(from)) : [];
  return [
    ...silent.map((f) => `${from} に ${f} から渡されたデータ（${HANDOFFS}/${f}/）がありますが、.cupola/config.yaml の ${f} に sends: [${from}] が無いので、比べていません`),
    ...[...(r?.sent ?? [])].flatMap(([to, sent]) => {
    const { dir, now, side: there } = reach(to)!;
    const shared = side.now.scenarios.filter((s) => now.scenarios.some((x) => x.id === s.id));
    const none = shared.filter((s) => ![...sent.keys()].some((f) => f.startsWith(`${s.id}.`)));
    const odd = compare(sent, filesIn(inboxOf(dir, from)));
    const used = run("git", ["grep", "-lF", "--untracked", HANDOFFS, "--", ".", `:(exclude)${HANDOFFS}`, ":(exclude,glob)**/*.md", ":(exclude).ael", ":(exclude).cupola"], dir).code === 0;
    return [
      ...sayGaps(odd).map((g) => `${from} が ${to} へ渡すデータが、${to} のテストで使っている写し（${HANDOFFS}/${from}/）と違います。${g}${there ? "" : `。形を変えるなら、${to} もエピックの対象に足してください`}`),
      ...(none.length ? [`${from} と ${to} の両方にあるシナリオなのに、${from} のテストが渡したデータを書いていません: ${none.map((s) => s.id).join("、")}（"$CUPOLA_SENT/${to}/<シナリオの id>.json" など）`] : []),
      ...(sent.size && !used ? [`${to} のどのテストも、${HANDOFFS}/${from}/ のデータを使っていません`] : []),
    ];
  }),
  ];
}

/** 写しを隠して受ける側を流し、それでも通るテストを探す。手で作ったデータで確かめている。 */
function unusedData(side: Runnable, reach: Reach): string[] {
  const inbox = join(side.dir, HANDOFFS);
  if (!existsSync(inbox) || !side.project.test) return [];
  const bodies = bodiesOf(side.dir, side.now.scenarios);
  return readdirSync(inbox).flatMap((from) => {
    const data = filesIn(inboxOf(side.dir, from));
    const theirs = reach(from)?.now.scenarios ?? [];
    const duties = dutiesOf([side]).filter((d) => theirs.some((s) => s.id === d.scenario.id) && [...data.keys()].some((f) => f.startsWith(`${d.scenario.id}.`)));
    if (duties.length === 0) return [];
    const ran = borrow(side.dir, from, [...data].map(([file, was]) => ({ file, was })), () => runTests(side)).ran ?? [];
    const idle = duties.filter((d) => d.tests.every((t) => verdict(t, bodies(t)?.body ?? "", ran) === undefined)).map((d) => d.scenario.id);
    return idle.length ? [`${side.project.name} のテストが、${HANDOFFS}/${from}/ のデータが無くても通ります。手で作ったデータではなく、このデータを入力にしてください: ${[...new Set(idle)].join("、")}`] : [];
  });
}

// ---- 覚えておく

/** 流した中身の印。エピックの文書だけの直しでは変わらない。`committed` は、コミットした中身だけで計算する。 */
export function stateOf(tower: Tower, sides: Pick<Runnable, "dir">[], committed = false): string {
  const hash = createHash("sha256");
  for (const dir of new Set([tower.here, ...sides.map((s) => s.dir)])) {
    const tmp = mkdtempSync(join(tmpdir(), "cupola-index-"));
    const env = { GIT_INDEX_FILE: join(tmp, "index") };
    const top = git(dir, "rev-parse", "--show-toplevel");
    for (const args of [["read-tree", "HEAD"], ...(committed ? [] : [["add", "-A"]]), ["rm", "-rq", "--cached", "--ignore-unmatch", ".cupola/epics"]])
      run("git", args, top, env);
    hash.update(run("git", ["write-tree"], top, env).out);
    rmSync(tmp, { recursive: true, force: true });
  }
  return hash.digest("hex");
}

/**
 * エピックで変えた行だけの印。人が見てから中身が変わったかを、これで見分ける。
 * ベースブランチを取り込んでも、このエピックの変更が同じなら変わらない。
 */
export function changeOf(tower: Tower, sides: Pick<Runnable, "dir" | "project">[]): string {
  const lines = [{ dir: tower.here, base: tower.base }, ...sides.map((s) => ({ dir: s.dir, base: s.project.base }))].map(({ dir, base }) => {
    const tmp = mkdtempSync(join(tmpdir(), "cupola-index-"));
    const env = { GIT_INDEX_FILE: join(tmp, "index") };
    const top = git(dir, "rev-parse", "--show-toplevel");
    run("git", ["read-tree", "HEAD"], top, env);
    run("git", ["add", "-A"], top, env);
    const diff = run("git", ["diff", "--cached", "--binary", "--no-color", "--no-ext-diff", forkOf(dir, base), "--", ".", ":(exclude).cupola/epics", ":(exclude).cupola/cases"], top, env).out;
    rmSync(tmp, { recursive: true, force: true });
    return diff.split("\n").filter((l) => !/^(index |@@ | )/.test(l)).join("\n");
  });
  return digest(...new Set(lines));
}

const fileOf = (t: Tower, epic: string) => join(t.store, "runs", `${epic}.json`);
export function remember(t: Tower, epic: string, sides: Runnable[], ok: boolean): void {
  mkdirSync(dirname(fileOf(t, epic)), { recursive: true });
  writeFileSync(fileOf(t, epic), JSON.stringify({ state: stateOf(t, sides), ok }));
}
export function lastRun(t: Tower, epic: string, sides: Runnable[], committed = false): "通った" | "落ちた" | "まだ" {
  if (!existsSync(fileOf(t, epic))) return "まだ";
  const last = JSON.parse(readFileSync(fileOf(t, epic), "utf8")) as { state: string; ok: boolean };
  return last.state !== stateOf(t, sides, committed) ? "まだ" : last.ok ? "通った" : "落ちた";
}
export const digest = (...parts: string[]) => createHash("sha256").update(parts.join("\0")).digest("hex").slice(0, 16);

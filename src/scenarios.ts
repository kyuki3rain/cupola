/** 同じ決まりのシナリオを、その決まりを使う全部の場所に流す。 */
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Side } from "./epic.ts";
import { FEATURES, featuresIn, type Kept } from "./features.ts";
import { plain } from "./formats.ts";
import { git, run, shell, tail } from "./run.ts";
import type { Tower } from "./tower.ts";

type Runnable = Pick<Side, "project" | "dir" | "now">;
export interface Turn {
  side: Runnable;
  place: string;
  scenarios: Kept[];
}

/** どの場所に、どのシナリオを流すか。プロジェクトの名前か場所の id のタグがあれば、そこだけ。 */
export function turnsOf(tower: Tower, sides: Runnable[], features: Kept[]): Turn[] {
  const names = new Set([...tower.projects.map((p) => p.name), ...sides.flatMap((s) => s.now.places.map((p) => p.id))]);
  return sides.flatMap((side) =>
    side.now.places.flatMap((p) => {
      const scenarios = features.filter((s) => {
        const only = s.tags.filter((x) => names.has(x));
        return s.tags.some((x) => p.rules.includes(x)) && (only.length === 0 || only.includes(side.project.name) || only.includes(p.id));
      });
      return scenarios.length ? [{ side, place: p.id, scenarios }] : [];
    }),
  );
}

/** 流すシナリオだけを残した features を作る。 */
function cut(tree: string, scenarios: Kept[], to: string): void {
  const all = featuresIn(tree);
  for (const file of new Set(scenarios.map((s) => s.file))) {
    const drop = all.filter((s) => s.file === file && !scenarios.some((k) => k.file === file && k.name === s.name));
    const lines = readFileSync(join(tree, FEATURES, file), "utf8").split("\n");
    const kept = lines.filter((_, i) => !drop.some((s) => i + 1 >= s.lines[0] && i + 1 <= s.lines[1]));
    mkdirSync(dirname(join(to, file)), { recursive: true });
    writeFileSync(join(to, file), kept.join("\n"));
  }
}

interface Report {
  elements?: { type?: string; name: string; steps?: { hidden?: boolean; result?: { status?: string; error_message?: string | string[] } }[] }[];
}

/** 失敗の訳から、何が違ったかの分かる所だけを残す。 */
function gist(message: string): string {
  const lines = message.replace(/\x1b\[[0-9;]*m/g, "").split("\n").map((l) => l.trimEnd()).filter((l) => l.trim());
  const kept = /^Traceback|\bconftest\.py\b|^\w+ = <function/m.test(message) ? lines.slice(-6) : lines.filter((l) => !/^\s+at /.test(l)).slice(0, 8);
  return kept.map((l) => `\n      ${l}`).join("");
}

/** Cucumber の JSON から、通らなかったシナリオとその訳を拾う。 */
export function failures(report: unknown, scenarios: { name: string; count: number }[]): string[] {
  const all = (Array.isArray(report) ? (report as Report[]) : []).flatMap((f) => f.elements ?? []);
  const ran = all.filter((e) => e.type !== "background");
  // 背景を別の要素に分ける道具では、すぐ前の背景のステップも足して数える。
  const before = new Map(ran.map((e) => [e, all[all.indexOf(e) - 1]?.type === "background" ? (all[all.indexOf(e) - 1]?.steps?.length ?? 0) : 0]));
  return scenarios.flatMap((s) => {
    const mine = ran.filter((e) => plain(e.name) === plain(s.name) || plain(e.name).startsWith(`${plain(s.name)}--@`));
    if (mine.length === 0) return [`${s.name}: 流れていません`];
    return mine.flatMap((e) => {
      const as = mine.length > 1 ? `${s.name}（${mine.indexOf(e) + 1}つ目の例）` : s.name;
      const bad = (e.steps ?? []).find((p) => p.result?.status !== "passed");
      if (bad) return [`${as}: ${bad.result?.status ?? "結果がありません"}${gist([bad.result?.error_message ?? ""].flat().join("\n"))}`];
      // 定義の無いステップを、報告に書かずに黙って落とす道具がある（pytest-bdd）。
      const ran = (e.steps ?? []).filter((p) => !p.hidden).length + (before.get(e) ?? 0);
      return ran < s.count ? [`${as}: ${s.count} ステップのうち ${ran} しか流れていません（ステップの定義が無い？）`] : [];
    });
  });
}

/** コマンドの出力は `log` に残し、落ちた時だけ終わりの方を見せる。 */
export function runAll(tower: Tower, tree: string, sides: Runnable[], log: string, say: (line: string) => void): boolean {
  mkdirSync(dirname(log), { recursive: true });
  writeFileSync(log, "");
  let ok = true;
  const fail = (line: string) => {
    ok = false;
    say(`✗ ${line}`);
  };
  for (const { side, place, scenarios } of turnsOf(tower, sides, featuresIn(tree))) {
    const where = `${side.project.name} の ${place}`;
    if (!side.project.scenarios) {
      fail(`${where}: シナリオを流すコマンドがありません（.cupola/config.yaml の scenarios）`);
      continue;
    }
    const tmp = mkdtempSync(join(tmpdir(), "cupola-run-"));
    try {
      const features = join(tmp, "features");
      const report = join(tmp, "report.json");
      cut(tree, scenarios, features);
      const r = shell(side.project.scenarios, side.dir, { CUPOLA_FEATURES: features, CUPOLA_PLACE: place, CUPOLA_REPORT: report });
      appendFileSync(log, `\n# ${where}\n${r.out}\n`);
      if (!existsSync(report)) {
        fail(`${where}: 結果のファイル（CUPOLA_REPORT）ができていません${side.project.setup ? `（準備がまだなら、${side.dir} で ${side.project.setup}）` : ""}\n${tail(r.out, 15)}`);
        continue;
      }
      const bad = failures(JSON.parse(readFileSync(report, "utf8")), scenarios);
      if (bad.length) for (const b of bad) fail(`${where}: ${b}`);
      else if (r.code !== 0) fail(`${where}: 報告では全部通っていますが、コマンドは失敗しています（終了コード ${r.code}）\n${tail(r.out, 15)}`);
      else say(`✓ ${where}: ${scenarios.length} 件`);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }
  for (const s of sides)
    if (s.project.test) {
      const r = shell(s.project.test, s.dir);
      appendFileSync(log, `\n# ${s.project.name} のテスト\n${r.out}\n`);
      if (r.code === 0) say(`✓ ${s.project.name} のテスト`);
      else fail(`${s.project.name} のテスト（${s.project.test}）\n${tail(r.out, 25)}`);
    }
  if (!ok) say(`出力の全部: ${log}`);
  return ok;
}

/** 流した中身の印。エピックの文書だけの直しでは変わらない。 */
function stateOf(tower: Tower, sides: Runnable[]): string {
  const hash = createHash("sha256");
  for (const dir of new Set([tower.here, ...sides.map((s) => s.dir)])) {
    const tmp = mkdtempSync(join(tmpdir(), "cupola-index-"));
    const env = { GIT_INDEX_FILE: join(tmp, "index") };
    const top = git(dir, "rev-parse", "--show-toplevel");
    for (const args of [["read-tree", "HEAD"], ["add", "-A"], ["rm", "-rq", "--cached", "--ignore-unmatch", ".cupola/epics"]])
      run("git", args, top, env);
    hash.update(run("git", ["write-tree"], top, env).out);
    rmSync(tmp, { recursive: true, force: true });
  }
  return hash.digest("hex");
}

const fileOf = (t: Tower, epic: string) => join(t.store, "runs", `${epic}.json`);
export function remember(t: Tower, epic: string, sides: Runnable[], ok: boolean): void {
  mkdirSync(dirname(fileOf(t, epic)), { recursive: true });
  writeFileSync(fileOf(t, epic), JSON.stringify({ state: stateOf(t, sides), ok }));
}
export function lastRun(t: Tower, epic: string, sides: Runnable[]): "通った" | "落ちた" | "まだ" {
  if (!existsSync(fileOf(t, epic))) return "まだ";
  const last = JSON.parse(readFileSync(fileOf(t, epic), "utf8")) as { state: string; ok: boolean };
  return last.state !== stateOf(t, sides) ? "まだ" : last.ok ? "通った" : "落ちた";
}

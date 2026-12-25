/** 同じ決まりのシナリオを、その決まりを使う全部の場所に流す。 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Side } from "./epic.ts";
import { FEATURES, featuresIn, type Kept } from "./features.ts";
import { plain } from "./formats.ts";
import { git, run, shell } from "./run.ts";
import type { Tower } from "./tower.ts";

type Runnable = Pick<Side, "project" | "dir" | "now">;
export interface Turn {
  side: Runnable;
  place: string;
  scenarios: Kept[];
}

/** どの場所に、どのシナリオを流すか。プロジェクト名のタグがあれば、そのプロジェクトだけ。 */
export function turnsOf(tower: Tower, sides: Runnable[], features: Kept[]): Turn[] {
  const names = new Set(tower.projects.map((p) => p.name));
  return sides.flatMap((side) =>
    side.now.places.flatMap((p) => {
      const scenarios = features.filter((s) => {
        const only = s.tags.filter((x) => names.has(x));
        return s.tags.some((x) => p.rules.includes(x)) && (only.length === 0 || only.includes(side.project.name));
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
  elements?: { type?: string; name: string; steps?: { result?: { status?: string; error_message?: string | string[] } }[] }[];
}

/** Cucumber の JSON から、通らなかったシナリオとその訳を拾う。 */
export function failures(report: unknown, scenarios: { name: string }[]): string[] {
  const ran = (Array.isArray(report) ? (report as Report[]) : []).flatMap((f) => f.elements ?? []).filter((e) => e.type !== "background");
  return scenarios.flatMap((s) => {
    const mine = ran.filter((e) => plain(e.name) === plain(s.name) || plain(e.name).startsWith(`${plain(s.name)}--@`));
    if (mine.length === 0) return [`${s.name}: 流れていません`];
    const bad = mine.flatMap((e) => (e.steps?.length ? e.steps : [{}])).find((p) => p.result?.status !== "passed");
    if (!bad) return [];
    const why = [bad.result?.error_message ?? ""].flat().join("\n").trim().split("\n")[0];
    return [`${s.name}: ${bad.result?.status ?? "ステップの定義がありません"}${why ? `（${why}）` : ""}`];
  });
}

export function runAll(tower: Tower, tree: string, sides: Runnable[], say: (line: string) => void): boolean {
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
      shell(side.project.scenarios, side.dir, { CUPOLA_FEATURES: features, CUPOLA_PLACE: place, CUPOLA_REPORT: report });
      if (!existsSync(report)) {
        fail(`${where}: 結果のファイル（CUPOLA_REPORT）ができていません`);
        continue;
      }
      const bad = failures(JSON.parse(readFileSync(report, "utf8")), scenarios);
      if (bad.length) for (const b of bad) fail(`${where}: ${b}`);
      else say(`✓ ${where}: ${scenarios.length} 件`);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }
  for (const s of sides)
    if (s.project.test) {
      if (shell(s.project.test, s.dir) === 0) say(`✓ ${s.project.name} のテスト`);
      else fail(`${s.project.name} のテスト（${s.project.test}）`);
    }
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

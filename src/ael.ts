/** AEL の道具を動かして、決まり、場所、決定を読む。 */
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findUp } from "./tower.ts";
import { git, gitOk, run, Stop } from "./run.ts";

export interface Rule {
  id: string;
  title: string;
  /** 決まりの文。題名、本文、補足。 */
  text: string;
  /** シナリオのほかに確かめるもの、または確かめない理由があるか。 */
  covered: boolean;
}
export interface Place {
  id: string;
  title: string;
  rules: string[];
  /** つながっているコード。`file` か `file#symbol`。 */
  anchors: string[];
}
export interface Decision {
  id: string;
  title: string;
  statement: string;
  by?: "人" | "AI";
  words?: string;
  rules: string[];
}
export interface Model {
  rules: Rule[];
  places: Place[];
  decisions: Decision[];
}
export const EMPTY: Model = { rules: [], places: [], decisions: [] };

const ENV = { AEL_NO_DAEMON: "1", NO_COLOR: "1" };
export function ael(dir: string, ...args: string[]) {
  return run(binary(dir), args, dir, ENV);
}
/** CUPOLA_AEL、Quintael が入れたもの、PATH の順に探す。 */
function binary(dir: string): string {
  if (process.env.CUPOLA_AEL) return process.env.CUPOLA_AEL;
  const at = findUp(dir, ".quintael/bin");
  const put = at && readdirSync(join(at, ".quintael/bin")).find((f) => /^ael-[\d.]+$/.test(f));
  if (put) return join(at, ".quintael/bin", put);
  const hit = (process.env.PATH ?? "").split(":").find((p) => p && existsSync(join(p, "ael")));
  if (hit) return join(hit, "ael");
  throw new Stop("AEL が見つかりません。curl -fsSL https://ael.sh | sh で入れるか、CUPOLA_AEL で場所を教えてください");
}

interface Key {
  kind: string;
  id: string;
}
interface Match {
  entity: {
    key: Key;
    title: string;
    statement: string;
    description?: string;
    body: Record<string, Record<string, unknown>>;
    extra?: { by?: "人" | "AI"; words?: string };
  };
  impl_binding?: {
    code?: { kind: string; name?: string; file?: string; path?: string; tag?: string }[];
    verified_by?: unknown[];
    unverified?: unknown[];
  };
}

/** そのフォルダの .ael を読む。無ければ空。読めなければ例外。 */
export function readModel(dir: string): Model {
  if (!existsSync(join(dir, ".ael"))) return EMPTY;
  const r = ael(dir, "inspect", "--all", "--json", "--root", dir);
  if (r.code !== 0) {
    if (!readdirSync(join(dir, ".ael")).some((f) => f.endsWith(".k"))) return EMPTY;
    throw new Stop(`.ael を読めません（${dir}）\n${(r.out + r.err).trim()}`);
  }
  const all = (JSON.parse(r.out) as { matches: Match[] }).matches;
  const model: Model = { rules: [], places: [], decisions: [] };
  for (const { entity: e, impl_binding: b } of all) {
    const body = Object.values(e.body)[0] ?? {};
    const refs = (...names: string[]) => names.flatMap((n) => ((body[n] as Key[] | undefined) ?? []).map((k) => k.id));
    const { kind, id } = e.key;
    if (kind === "requirement" || kind === "invariant")
      model.rules.push({
        id,
        title: e.title,
        text: [e.title, e.statement, e.description ?? ""].join("\n").trim(),
        covered: Boolean(b?.verified_by?.length || b?.unverified?.length),
      });
    else if (kind === "decision")
      model.decisions.push({ id, title: e.title, statement: e.statement, ...e.extra, rules: refs("governs", "affects") });
    else if (kind === "operation" || kind === "component" || kind === "flow") {
      const rules = refs("satisfies", "preserves");
      if (rules.length)
        model.places.push({
          id,
          title: e.title,
          rules,
          anchors: (b?.code ?? []).map((c) => (c.name ? `${c.file ?? ""}#${c.name}` : (c.path ?? c.file ?? `@${c.tag}`))),
        });
    }
  }
  // コンポーネントは、中の操作が受け持たない決まりだけの場所になる。
  model.places = model.places
    .map((p) =>
      p.id.includes("::")
        ? p
        : { ...p, rules: p.rules.filter((r) => !model.places.some((o) => o.id.startsWith(`${p.id}::`) && o.rules.includes(r))) },
    )
    .filter((p) => p.rules.length > 0);
  return model;
}

/** 前のコミットの .ael を読む。 */
export function readModelAt(dir: string, commit: string): Model {
  const prefix = git(dir, "rev-parse", "--show-prefix");
  if (!gitOk(dir, "cat-file", "-e", `${commit}:${prefix}.ael`)) return EMPTY;
  const tmp = mkdtempSync(join(tmpdir(), "cupola-"));
  try {
    const r = run("sh", ["-c", 'git archive "$1" .ael | tar -x -C "$2"', "sh", commit, tmp], dir);
    if (r.code !== 0) throw new Stop(`${commit} の .ael を取り出せません\n${r.err}`);
    git(tmp, "init", "-q");
    return readModel(tmp);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** コミットする前の変更を、AEL は「人の確認待ち」と言う。それは間違いではないので数えない。 */
export function checkModel(dir: string): string[] {
  const r = ael(dir, "check", "--json", "--root", dir);
  let found: { severity: string; rule: string; message: string; loc?: { file: string; line?: number } }[];
  try {
    found = JSON.parse(r.out).diagnostics;
  } catch {
    return [`ael check が動きません: ${(r.out + r.err).trim()}`];
  }
  return found
    .filter((d) => (d.severity === "error" || d.rule === "pin/needs-update") && d.rule !== "spec/readonly")
    .map((d) => `${d.loc ? `${d.loc.file}:${d.loc.line ?? ""} ` : ""}${d.message}（${d.rule}）`);
}

/** 場所ごとの、コードの行。見つからないものは入らない。 */
export function linesOf(dir: string, ids: string[]): { place: string; file: string; from: number; to: number }[] {
  if (ids.length === 0) return [];
  const keys = ids.map((i) => `${i.includes("::") ? "operation" : "component"}.${i}`);
  const r = ael(dir, "inspect", ...keys, "--json", "--root", dir);
  if (r.code !== 0) return [];
  const found = (JSON.parse(r.out).resolved_anchors ?? []) as {
    entity: Key;
    file: string;
    start_line: number;
    end_line: number;
  }[];
  return found
    .filter((a) => ids.includes(a.entity.id))
    .map((a) => ({ place: a.entity.id, file: a.file, from: a.start_line, to: a.end_line }));
}

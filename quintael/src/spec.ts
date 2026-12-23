import { posix } from "node:path";
import { ael } from "./ael.ts";
import type { Outcome } from "./check.ts";
import type { Config, Model } from "./config.ts";

/** A promise AEL has a model keep: the invariant, and the definition that stands for it there. */
export interface Promised {
  invariant: string;
  def: string;
}

export interface Spec {
  outcomes: Outcome[];
  /** By the model's name; undefined when AEL could not read the spec at all. */
  promises: Map<string, Promised[]> | undefined;
  /** Models whose Quint files, and all they stand for, are as they were pinned. */
  settled: Set<string>;
}

interface Key {
  kind: string;
  id: string;
}
interface Entity {
  entity: { key: Key; loc: { file: string } };
  impl_binding?: { verified_by?: { kind: string; path?: string; purpose?: string }[] };
}
interface Diagnostic {
  severity: string;
  rule: string;
  message: string;
  loc?: { file: string; line: number };
}

const json = <T>(text: string): T | undefined => {
  try {
    return JSON.parse(text) as T;
  } catch {
    return undefined;
  }
};

/** What was pinned is not what is there now, or was never pinned: `ael pin` is what settles it. */
const unpinned = (d: Diagnostic) => /^drift\/|^pin\/needs-update$/.test(d.rule);

/**
 * What AEL says, sorted by what to do about it, and whether each model stands for what AEL says it
 * does. AEL is where that is written: `verified_by` names the model's file, and for an invariant
 * `purpose` names the definition in it. It names the entry's own file in `.ael/` too: AEL pins what
 * is named there, so a changed text stays an error until it is pinned again, commits or not.
 */
export async function checkSpec(config: Config, models: Model[]): Promise<Spec> {
  const { root } = config;
  const checked = await ael(root, ["check", "--json"]);
  const found = json<{ diagnostics: Diagnostic[] }>(checked.stdout)?.diagnostics;
  const all = await ael(root, ["inspect", "--all", "--json"]);
  const entities = all.code === 0 ? json<{ matches: Entity[] }>(all.stdout)?.matches : undefined;

  // An edit of the spec waits for a person, who accepts it by committing it: nothing to put right.
  const wrong = (found ?? []).filter(
    (d) => d.severity === "error" && d.rule !== "spec/readonly" && !unpinned(d),
  );
  const outcomes: Outcome[] = [
    {
      step: "spec",
      what: "要件（AEL）",
      ok: found !== undefined && entities !== undefined && wrong.length === 0,
      detail:
        found === undefined || (entities === undefined && wrong.length === 0)
          ? (found === undefined ? checked.out : all.out).trim().split("\n")
          : wrong.map((d) => `${d.loc ? `${d.loc.file}:${d.loc.line} ` : ""}${d.message}`),
    },
  ];
  if (found === undefined || entities === undefined)
    return { outcomes, promises: undefined, settled: new Set() };

  const link = links(config, models, entities);
  outcomes.push({
    step: "model",
    what: "要件とモデルの対応",
    ok: link.wrong.length === 0,
    detail: [...link.wrong, ...link.notes],
  });
  // AEL does not look at the pins while the spec itself is wrong: silence says nothing then.
  if (wrong.length > 0) return { outcomes, promises: link.promises, settled: new Set() };
  const pending = found.filter(unpinned).map((d) => /`([^`]+)`/.exec(d.message)?.[1] ?? d.message);
  // The text of a requirement alone: only a person or an AI can tell whether the model is still right.
  const files = [...new Set(pending)].sort().map((f) => {
    if (f === ".ael/ael.pins") return "まだ一度も pin していません";
    const stale = models.filter((m) => {
      const own = filesOfModel(config, m);
      return (
        !own.some((x) => pending.includes(x)) &&
        entities.some(
          (e) => e.entity.loc.file === f && filesOf(e).some((x) => own.includes(x ?? "")),
        )
      );
    });
    return stale.length > 0
      ? `${f}（モデル ${stale.map((m) => m.name).join(", ")} は前のまま。見直して、直す所が無いか確かめてください）`
      : f;
  });
  outcomes.push({
    step: "pin",
    what: pending.length > 0 ? "pin がまだ" : "pin",
    ok: pending.length === 0,
    detail: files,
  });
  // With no pins at all AEL names none of the files.
  const none = pending.includes(".ael/ael.pins");
  const settled = models.filter((m) => {
    const own = filesOfModel(config, m);
    const from = entities.filter((e) => filesOf(e).some((f) => own.includes(f ?? "")));
    return (
      !none && ![...own, ...from.map((e) => e.entity.loc.file)].some((f) => pending.includes(f))
    );
  });
  return { outcomes, promises: link.promises, settled: new Set(settled.map((m) => m.name)) };
}

const pathOf = (config: Config, file: string) => posix.join(config.models, file);
const filesOfModel = (config: Config, m: Model) =>
  [`${m.name}.qnt`, ...Object.keys(m.imports)].map((f) => pathOf(config, f));
const filesOf = (e: Entity) => (e.impl_binding?.verified_by ?? []).map((v) => v.path);

function links(config: Config, models: Model[], entities: Entity[]) {
  const promises = new Map<string, Promised[]>(models.map((m) => [m.name, []]));
  const wrong: string[] = [];
  const alone: string[] = [];
  for (const e of entities) {
    const { kind, id } = e.entity.key;
    const { file } = e.entity.loc;
    const modelled = filesOf(e).some((f) => f?.startsWith(`${config.models}/`));
    if (modelled && !filesOf(e).includes(file))
      wrong.push(`${id}: verified_by に、自分のファイル impl.file("${file}") も挙げてください`);
    if (kind !== "invariant") continue;
    let any = false;
    for (const v of e.impl_binding?.verified_by ?? []) {
      const model = models.find((m) => v.path === pathOf(config, `${m.name}.qnt`));
      if (!model) continue;
      any = true;
      const def = v.purpose?.trim() ?? "";
      if (/^[A-Za-z_]\w*$/.test(def)) promises.get(model.name)?.push({ invariant: id, def });
      else
        wrong.push(
          `性質 ${id}: AEL の impl.file("${v.path}") の purpose に、モデルでの約束の名前だけを書いてください`,
        );
    }
    if (!any) alone.push(id);
  }
  // A file no entry names is pinned by none, and could change without anyone being told.
  const named = new Set(entities.flatMap(filesOf));
  for (const f of [...new Set(models.flatMap((m) => filesOfModel(config, m)))].sort())
    if (!named.has(f)) wrong.push(`${f} を verified_by に挙げている要件も性質もありません`);
  const notes =
    alone.length > 0
      ? [`モデルで確かめない性質: ${alone.join(", ")}（状態や順番が絡まないなら、このままでよい）`]
      : [];
  return { promises, wrong, notes };
}

/** What `ael pin` does, and nothing else. */
export async function pin(root: string): Promise<string> {
  const r = await ael(root, ["pin"]);
  if (r.code !== 0) throw new Error(`ael pin が失敗しました:\n${r.out.trim()}`);
  return r.out.trim();
}

import { spawn } from "node:child_process";
import type { Config, Model } from "./config.ts";
import { findHoles, vet } from "./holes.ts";
import type { Promised } from "./spec.ts";
import { staleness, suiteDir } from "./suite.ts";
import { describe } from "./trace.ts";

/** One thing `check` looked at. */
export interface Outcome {
  /** The step it belongs to, for what to do next. */
  step: "spec" | "model" | "pin" | "tests" | "product";
  what: string;
  ok: boolean;
  detail: string[];
}

export async function checkModel(
  config: Config,
  model: Model,
  promises: Promised[],
  seed: number,
  settled: boolean,
  /** For this search only: the model, and so its tests, stay what they are. */
  effort: Partial<Pick<Model, "steps" | "samples">> = {},
): Promise<Outcome[]> {
  const what = `モデル ${model.name}`;
  try {
    // It was found right before it was pinned, and the same search would find the same.
    if (settled) {
      const looked: Outcome = {
        step: "model",
        what: `${what}（変わっていないので、調べ直していません）`,
        ok: true,
        detail: [],
      };
      return [looked, ...(await checkTests(config, model))];
    }
    const defs = [...new Set(promises.map((p) => p.def))];
    await vet(model, defs);
    const { holes, never } = await findHoles({ ...model, ...effort }, defs, seed);
    const detail = [
      ...holes.flatMap((h) => [
        `${promises
          .filter((p) => p.def === h.promise)
          .map((p) => p.invariant)
          .join(", ")}（${h.promise}）が破れる手順:`,
        ...describe(model, h.trace).map((l, i) => `  ${i + 1}. ${l}`),
      ]),
      ...never.map((n) => `${n} が一度も起きませんでした。探し足りないか、モデルが違います`),
    ];
    const looked: Outcome = { step: "model", what, ok: detail.length === 0, detail };
    return [looked, ...(await checkTests(config, model))];
  } catch (e) {
    return [
      {
        step: "model",
        what,
        ok: false,
        detail: String(e instanceof Error ? e.message : e).split("\n"),
      },
    ];
  }
}

async function checkTests(config: Config, model: Model): Promise<Outcome[]> {
  if (model.observe.length === 0) return [];
  const old = await staleness(suiteDir(config, model), model);
  return [
    {
      step: "tests",
      what: `テスト群 ${model.name}`,
      ok: old === undefined,
      detail: old ? [`${old}（quintael generate）`] : [],
    },
  ];
}

/** The project's own command, its output shown as it comes. */
export function checkProduct(root: string, command: string): Promise<Outcome> {
  return new Promise((resolve) => {
    const child = spawn(command, { cwd: root, shell: true, stdio: "inherit" });
    const end = (ok: boolean, detail: string[]) =>
      resolve({ step: "product", what: `製品（${command}）`, ok, detail });
    child.once("error", (e) => end(false, [e.message]));
    child.once("close", (code) => end(code === 0, code === 0 ? [] : [`終了コード ${code}`]));
  });
}

/** What to do after a check: the first step that is not right yet, since the later ones follow it. */
export function nextStep(outcomes: Outcome[], models: boolean): string | undefined {
  const bad = (step: Outcome["step"]) => outcomes.some((o) => o.step === step && !o.ok);
  if (bad("spec")) return "要件（AEL）を修正してください（スキル quintael-ael）";
  if (bad("model"))
    return [
      "上を見て、どれかをしてください",
      "  - 対応や書き方が違う: モデルか verified_by を直す（スキル quintael-quint）",
      "  - 要件に書いてあるのに、モデルがそう動かない: モデルを直す（スキル quintael-quint）",
      "  - 要件が決まっていない、要件どおりでも破れる: 人に聞いて、要件を直す（スキル quintael-ael）",
    ].join("\n");
  if (bad("pin"))
    return `変えたのが上に挙げたものだけで、仕様が固まったなら、quintael pin を実行してください\n  頼まれていないものが混じっていたら、先に元へ戻してください`;
  if (bad("tests")) return "quintael generate を実行してください";
  if (bad("product")) return "製品か、テスト群を流すつなぎを直してください";
  if (!models)
    return "状態や順番が絡む要件があれば、モデルを書いてください（スキル quintael-quint）";
  return undefined;
}

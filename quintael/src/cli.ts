#!/usr/bin/env node
import { randomInt } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { checkModel, checkProduct, nextStep, type Outcome } from "./check.ts";
import { CONFIG, loadConfig, loadModels } from "./config.ts";
import { generate } from "./generate.ts";
import { vet } from "./holes.ts";
import { init } from "./init.ts";
import { checkSpec, pin } from "./spec.ts";
import { readTraces, staleness, suiteDir, writeSuite } from "./suite.ts";

const USAGE = `quintael <command>

  init [--skills <場所>] [--renew-skills]   AEL とスキルと設定を置く（あるものは書き換えない）
  check [モデル…] [--all]                   要件・モデル・テスト群・製品を確かめる（書き換えない）
  pin                                       要件・対応・モデルの穴が無ければ、今の内容で決まりと記録する（ael pin）
  generate [モデル…] [--fresh]              モデルからテスト群を作る（使えるテストは残す）

  --skills           スキルの場所（省くと .claude/skills）
  --renew-skills     手で直したスキルも、新しいもので上書きする
  --all              変わっていないモデルも、もう一度調べる（CI や、.yml を変えたとき）
  --fresh            今のテストを気にせず、一から選び直す
  --steps <数>       check で、一つの手順の長さをモデルの設定の代わりに使う
  --samples <数>     check で、試す手順の数をモデルの設定の代わりに使う
  --seed <数>        設定の seed の代わりに使う。random なら毎回変え、使った種を出す
                     （check にこの三つのどれかを付けると、変わっていないモデルも調べる）`;

/** The nearest directory above that Quintael is set up in. */
function rootOf(from: string): string {
  for (let dir = resolve(from); ; dir = dirname(dir)) {
    if (existsSync(join(dir, CONFIG))) return dir;
    if (dir === dirname(dir)) throw new Error(`${CONFIG} がありません（quintael init）`);
  }
}

const KNOWS: Record<string, string[]> = {
  init: ["skills", "renew-skills"],
  check: ["all", "steps", "samples", "seed"],
  pin: ["seed"],
  generate: ["fresh", "seed"],
};

async function main(argv: string[]): Promise<number> {
  const [command = "help", ...rest] = argv;
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      skills: { type: "string" },
      "renew-skills": { type: "boolean" },
      all: { type: "boolean" },
      fresh: { type: "boolean" },
      steps: { type: "string" },
      samples: { type: "string" },
      seed: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help || ["help", "--help", "-h"].includes(command)) {
    console.log(USAGE);
    return 0;
  }
  const known = KNOWS[command];
  if (!known) throw new Error(`知らないコマンド: ${command}\n\n${USAGE}`);
  const odd = Object.keys(values).find((k) => !known.includes(k));
  if (odd) throw new Error(`${command} に --${odd} はありません`);
  if (!["check", "generate"].includes(command) && positionals.length > 0)
    throw new Error(`${command} に引数はありません: ${positionals.join(" ")}`);

  if (command === "init") {
    const said = await init(
      process.cwd(),
      values.skills ?? ".claude/skills",
      values["renew-skills"] ?? false,
    );
    console.log(said.join("\n") || "もう揃っています");
    return 0;
  }

  const config = await loadConfig(rootOf(process.cwd()));
  if (values.seed !== undefined && !/^(\d{1,15}|random)$/.test(values.seed))
    throw new Error(`--seed は数か random です: ${values.seed}`);
  const told =
    values.seed === undefined
      ? config.seed
      : values.seed === "random"
        ? "random"
        : Number(values.seed);
  const effort: { steps?: number; samples?: number } = {};
  for (const key of ["steps", "samples"] as const) {
    const v = values[key];
    if (v === undefined) continue;
    if (!/^[1-9]\d{0,8}$/.test(v)) throw new Error(`--${key} は 1 以上の整数です: ${v}`);
    effort[key] = Number(v);
  }
  // What was asked to be searched in another way is searched, changed or not.
  const again =
    values.all ||
    positionals.length > 0 ||
    (command === "check" && [values.steps, values.samples, values.seed].some((v) => v));
  const seed = told === "random" ? randomInt(2 ** 31) : told;
  if (told === "random") console.log(`seed: ${seed}`);
  const models = await loadModels(config);
  const missing = positionals.find((p) => !models.some((m) => m.name === p));
  if (missing) throw new Error(`モデル ${missing} がありません`);
  const chosen = positionals.length ? models.filter((m) => positionals.includes(m.name)) : models;

  const tell = (o: Outcome) => {
    console.log([`${o.ok ? "✓" : "✗"} ${o.what}`, ...o.detail.map((d) => `    ${d}`)].join("\n"));
  };
  if (command === "generate") {
    if (chosen.length === 0) console.log(`${config.models} にモデルがありません`);
    // Tests are made of what is settled: what AEL agrees with, and is pinned.
    const { outcomes } = await checkSpec(config, models);
    const open = outcomes.filter((o) => !o.ok);
    if (open.length > 0) {
      open.forEach(tell);
      console.log(
        "\n次: 仕様がまだ固まっていません。quintael check を実行し、その案内に従ってください",
      );
      return 1;
    }
    for (const model of chosen) {
      if (model.observe.length === 0) {
        console.log(`${model.name}: observe が無いので、テスト群は作りません`);
        continue;
      }
      const dir = suiteDir(config, model);
      if (!values.fresh && values.seed === undefined && !(await staleness(dir, model))) {
        console.log(`${model.name}: テスト群は今のモデルのものです`);
        continue;
      }
      await vet(model);
      const before = values.fresh ? [] : await readTraces(dir);
      const s = await generate(model, seed, before);
      await writeSuite(dir, model, seed, s);
      const gone = before.length - s.kept.length;
      console.log(
        `${model.name}: テスト ${s.kept.length + s.added.length} 本（残した ${s.kept.length}、足した ${s.added.length}、外した ${gone}）。壊し方 ${s.tried} のうち ${s.tried - s.missed.length} を見つけます`,
      );
      if (s.missed.length > 0)
        console.log(
          [
            "  見つけられない壊し方（害が無いか、外から見えないもの）:",
            ...s.missed.map((m) => `    ${m}`),
          ].join("\n"),
        );
    }
    if (chosen.length > 0)
      console.log("\n次: テスト群を製品で流すつなぎを用意し、quintael check を実行してください");
    return 0;
  }

  const outcomes: Outcome[] = [];
  const add = (o: Outcome) => {
    tell(o);
    outcomes.push(o);
  };
  const { outcomes: said, promises, settled } = await checkSpec(config, models);
  said.forEach(add);
  // What the models must hold is read from it, so without it there is nothing to go on with.
  for (const model of promises ? chosen : [])
    for (const o of await checkModel(
      config,
      model,
      promises?.get(model.name) ?? [],
      seed,
      !again && settled.has(model.name),
      effort,
    ))
      add(o);
  if (command === "pin") {
    if (outcomes.some((o) => !o.ok && (o.step === "spec" || o.step === "model"))) {
      console.log(`\n記録しませんでした。\n次: ${nextStep(outcomes, true)}`);
      return 1;
    }
    console.log(`\n${await pin(config.root)}\n\n次: quintael generate を実行してください`);
    return 0;
  }
  if (config.test) {
    add(await checkProduct(config.root, config.test));
  }
  const next = nextStep(outcomes, models.length > 0);
  if (next) console.log(`\n次: ${next}`);
  return outcomes.every((o) => o.ok) ? 0 : 1;
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (e: unknown) => {
    console.error(`quintael: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  },
);

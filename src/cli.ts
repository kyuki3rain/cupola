#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { caseCommand } from "./commands/case.ts";
import { epicCommand } from "./commands/epic.ts";
import { initCommand } from "./commands/init.ts";
import { mergeCommand } from "./commands/merge.ts";
import { reviewCommand } from "./commands/review.ts";
import {
  answerCommand,
  askCommand,
  reopenCommand,
  settleCommand,
  sortCommand,
  statusCommand,
  withdrawCommand,
} from "./commands/steps.ts";
import { testCommand } from "./commands/test.ts";
import { tryCommand } from "./commands/try.ts";
import { waitCommand } from "./commands/wait.ts";
import { COMMANDS, type Command, describeDuration, limitOf } from "./config.ts";
import { context } from "./epics.ts";
import { stopAll } from "./exec.ts";

const USAGE = `cupola <command>

  init [--renew-skills]                設定のひな形とスキルを置く

人が使うもの
  case "<言葉>"                        ケースを置く（言葉は書き換えない。省くと標準入力から）
  try [エピック] [--port N]              手元で立てて触る（止めるまで動く）
  review [エピック] -c "…" [--scenario N]  気づいたことを伝える
  review [エピック] -r [-c "…"]           直してほしいと伝える
  review [エピック] -a <版> [-c "…"]      触った版（cupola try が出す）に合意する
  answer <番号> "<答え>" [-e エピック]     問いに答える（約束を緩めてよいかの問いは --yes か --no）
  merge [エピック]                       仕上がりに合意したエピックをベースブランチにマージする
  status [エピック]                      今どこで、次は何かを見る

AI が使うもの（エピックのワークツリーで）
  epic <ケース番号> <短い名前>            エピックのブランチとプロトタイプのワークツリーを作る
  epic                                 そこに書いたシナリオをエピックにする
  test [エピック]                        シナリオと製品のテストを流す（red / green）
  wait [エピック]                        版を出し、人を待つ（時間切れは終了コード 2）
  sort <none|use-case|behavior|finish> -n <件数> -c "…"   人の言葉を振り分ける
  ask "<問い>" [--option "…"]… [--loosens]   ふるまいの段で人に聞く
  withdraw <番号> -c "<理由>"             要らなくなった問いを取り下げる
  settle [--keeps | --loosens]          ふるまいを固定し、本実装へ進む
  reopen -c "<理由>"                     固定したふるまいを直しに戻る`;

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  const a = rest.findIndex((x) => x === "-a" || x === "--approve");
  if (command === "review" && a >= 0 && (rest[a + 1] ?? "-").startsWith("-"))
    throw new Error("approve には触った版が要ります（cupola try が出す -a <版>）");
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      comment: { type: "string", short: "c" },
      scenario: { type: "string" },
      approve: { type: "string", short: "a" },
      "request-changes": { type: "boolean", short: "r" },
      port: { type: "string" },
      epic: { type: "string", short: "e" },
      number: { type: "string", short: "n" },
      option: { type: "string", multiple: true },
      yes: { type: "boolean" },
      no: { type: "boolean" },
      loosens: { type: "boolean" },
      keeps: { type: "boolean" },
      "renew-skills": { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (!command || values.help || command === "help" || command === "--help" || command === "-h") {
    console.log(USAGE);
    return command ? 0 : 1;
  }
  const num = (v: string | undefined, name: string) => {
    if (v === undefined) return undefined;
    if (!/^\d+$/.test(v)) throw new Error(`${name} は数です: ${v}`);
    return Number(v);
  };
  if (command === "init") {
    await initCommand(process.cwd(), values["renew-skills"] ?? false);
    return 0;
  }
  if (!(COMMANDS as readonly string[]).includes(command)) {
    console.error(`知らないコマンド: ${command}\n\n${USAGE}`);
    return 1;
  }
  const ctx = await context(process.cwd());
  const limit = limitOf(ctx.config, command as Command);
  // wait keeps its own time and says when it is up; every other command is stopped here.
  if (command !== "wait" && limit !== undefined) stopAfter(limit, command === "try");
  switch (command) {
    case "case": {
      const text = positionals.length > 0 ? positionals.join(" ") : readFileSync(0, "utf8");
      await caseCommand(ctx, text);
      return 0;
    }
    case "epic":
      return epicCommand(ctx, positionals);
    case "test":
      return testCommand(ctx, positionals[0]);
    case "try":
      return tryCommand(ctx, positionals[0], num(values.port, "--port"), limit);
    case "review":
      await reviewCommand(ctx, {
        epic: positionals[0],
        comment: values.comment,
        scenario: num(values.scenario, "--scenario"),
        approve: values.approve,
        requestChanges: values["request-changes"] ?? false,
      });
      return 0;
    case "status":
      await statusCommand(ctx, positionals[0] ?? values.epic);
      return 0;
    case "answer":
      if (values.yes && values.no) throw new Error("--yes と --no はどちらか一つです");
      await answerCommand(
        ctx,
        values.epic,
        num(positionals[0], "問いの番号"),
        positionals.slice(1).join(" "),
        values.yes ? true : values.no ? false : undefined,
      );
      return 0;
    case "ask":
      await askCommand(
        ctx,
        values.epic,
        positionals.join(" "),
        values.option ?? [],
        values.loosens ?? false,
      );
      return 0;
    case "withdraw":
      await withdrawCommand(ctx, values.epic, num(positionals[0], "問いの番号"), values.comment);
      return 0;
    case "sort":
      await sortCommand(ctx, values.epic, positionals[0], num(values.number, "-n"), values.comment);
      return 0;
    case "settle":
      await settleCommand(ctx, positionals[0] ?? values.epic, {
        loosens: values.loosens ?? false,
        keeps: values.keeps ?? false,
      });
      return 0;
    case "reopen":
      await reopenCommand(ctx, positionals[0] ?? values.epic, values.comment);
      return 0;
    case "wait":
      return waitCommand(ctx, positionals[0], limit ?? ctx.config.timeout);
    case "merge":
      await mergeCommand(ctx, positionals[0]);
      return 0;
    default:
      console.error(`知らないコマンド: ${command}\n\n${USAGE}`);
      return 1;
  }
}

/** Stops the command and everything it started once its time limit has passed. */
function stopAfter(ms: number, expected: boolean): void {
  const timer = setTimeout(() => {
    const said = `時間の制限（${describeDuration(ms)}）を過ぎたので止めました`;
    if (expected) console.log(said);
    else
      console.error(`cupola: ${said}（.cupola/config.yaml の timeout / timeouts で変えられます）`);
    stopAll();
    process.exit(expected ? 0 : 1);
  }, ms);
  timer.unref();
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (e: unknown) => {
    console.error(`cupola: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  },
);

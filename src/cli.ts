#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { caseCommand } from "./commands/case.ts";
import { epicCommand } from "./commands/epic.ts";
import { mergeCommand } from "./commands/merge.ts";
import { reviewCommand } from "./commands/review.ts";
import { testCommand } from "./commands/test.ts";
import { tryCommand } from "./commands/try.ts";
import { waitCommand } from "./commands/wait.ts";
import { COMMANDS, type Command, describeDuration, limitOf } from "./config.ts";
import { context } from "./epics.ts";
import { stopAll } from "./exec.ts";

const USAGE = `cupola <command>

  case "<言葉>"                      ケースを置く（言葉は書き換えない。省くと標準入力から）
  epic <ケース番号> <短い名前>          エピックのブランチとプロトタイプのワークツリーを作る
  epic                               （ワークツリーで）振る舞いの差分をエピックにする
  test [エピック]                      振る舞いとシナリオを流す（red / green）
  try [エピック] [--port N]            手元で立てて触る（止めるまで動く）
  review [エピック] -c "…" [--scenario N]   レビューコメントを積む
  review [エピック] -a <版> [-c "…"]       触った版（cupola try が出す）を approve する
  review [エピック] -r [-c "…"]            request changes でレビューを閉じる
  wait [エピック]                      レビューかマージを待つ（時間切れは終了コード 2）
  merge [エピック]                     本実装の済んだエピックをベースブランチにマージする`;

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

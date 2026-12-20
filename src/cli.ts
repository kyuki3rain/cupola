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
import { COMMANDS, type Command, limitOf } from "./config.ts";
import { context } from "./epics.ts";
import { stopAll } from "./exec.ts";

const USAGE = `cupola <command>

  case "<言葉>"                      ケースを置く（言葉は書き換えない。省くと標準入力から）
  epic <ケース番号> <短い名前>          エピックのブランチとワークツリーを作る
  epic                               （ワークツリーで）振る舞いの差分をエピックにし、下書き PR を開く
  test [エピック]                      振る舞いとシナリオを流す（red / green）
  try [エピック] [--port N]            プロトタイプを手元で立てる
  review [エピック] -c "…" [--scenario N]   レビューコメントを積む
  review [エピック] -a | -r [-c "…"]        approve / request changes でレビューを閉じる
  wait [エピック] [--timeout 秒]        レビューかマージを待つ（時間切れは終了コード 2）
  merge [エピック]                     approve 済みのエピックをベースブランチにマージする`;

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      comment: { type: "string", short: "c" },
      scenario: { type: "string" },
      approve: { type: "boolean", short: "a" },
      "request-changes": { type: "boolean", short: "r" },
      timeout: { type: "string" },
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
  if (command !== "wait") stopAfter(limit, command === "try");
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
      return tryCommand(ctx, positionals[0], num(values.port, "--port"));
    case "review":
      await reviewCommand(ctx, {
        epic: positionals[0],
        comment: values.comment,
        scenario: num(values.scenario, "--scenario"),
        approve: values.approve ?? false,
        requestChanges: values["request-changes"] ?? false,
      });
      return 0;
    case "wait":
      return waitCommand(ctx, positionals[0], num(values.timeout, "--timeout") ?? limit / 1000);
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

const describeDuration = (ms: number) =>
  ms % 3_600_000 === 0
    ? `${ms / 3_600_000}h`
    : ms % 60_000 === 0
      ? `${ms / 60_000}m`
      : `${ms / 1000}s`;

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (e: unknown) => {
    console.error(`cupola: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  },
);

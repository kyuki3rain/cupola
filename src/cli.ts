#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { loadBeta } from "./beta.ts";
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
  unsayCommand,
  withdrawCommand,
} from "./commands/steps.ts";
import { testCommand } from "./commands/test.ts";
import { tryCommand } from "./commands/try.ts";
import { waitCommand } from "./commands/wait.ts";
import { COMMANDS, type Command, describeDuration, languageAt, limitOf } from "./config.ts";
import { context } from "./epics.ts";
import { stopAll } from "./exec.ts";
import { speak, t } from "./say.ts";

const usage = () =>
  t(
    `cupola <command>

  init [--language <xx>] [--renew-skills]   put the configuration and the skills in place

For people
  case "<words>"                       put a case down (kept word for word; from standard input when left out)
  try [epic] [--port N]                stand it up here and touch it (runs until stopped)
  review [epic] -c "…" [--scenario N]  say what you noticed
  review [epic] -r [-c "…"]            ask for changes
  review [epic] -a <version> [-c "…"]  agree to the version you touched (cupola try tells it)
  answer <number> "<answer>" [-e epic] answer a question (--yes or --no when it is about loosening a promise)
  merge [epic]                         merge an epic whose finish was agreed on into the base branch
  status [epic]                        see where things stand and what comes next

For the AI (in the epic's worktree)
  epic <case number> <short name>      make the epic's branches and the prototype's worktree
  epic                                 make an epic of the scenarios written there
  test [epic]                          run the scenarios and the product's tests (red / green)
  wait [epic]                          offer a version and wait for people (run it again when the time is up)
  sort <none|use-case|behavior|finish> -n <count> -c "…"   sort what people said
    [--instead]                          …in place of what was still to be done at that stage
  review … --sort <stage> --do "…"     record words said in the conversation and sort them at once
  unsay -c "<reason>"                  take the newest words back: they were recorded by mistake
  ask "<question>" [--option "…"]… [--loosens]   ask people, at the behavior stage
  withdraw <number> -c "<reason>"      withdraw a question no longer needed
  settle [--keeps | --loosens]         settle the behavior and go on to the implementation
  reopen -c "<reason>"                 go back to change settled behavior`,
    `cupola <command>

  init [--language <xx>] [--renew-skills]   設定のテンプレートとスキルを置く

人が使うもの
  case "<言葉>"                        ケースを置く（言葉は書き換えない。省くと標準入力から）
  try [エピック] [--port N]              手元で立てて触る（止めるまで動く）
  review [エピック] -c "…" [--scenario N]  気づいたことを伝える
  review [エピック] -r [-c "…"]           直してほしいと伝える
  review [エピック] -a <バージョン> [-c "…"]  触ったバージョン（cupola try が出す）に合意する
  answer <番号> "<答え>" [-e エピック]     問いに答える（約束を緩めてよいかの問いは --yes か --no）
  merge [エピック]                       仕上がりに合意したエピックをベースブランチにマージする
  status [エピック]                      今どこで、次は何かを見る

AI が使うもの（エピックのワークツリーで）
  epic <ケース番号> <短い名前>            エピックのブランチとプロトタイプのワークツリーを作る
  epic                                 そこに書いたシナリオをエピックにする
  test [エピック]                        シナリオと製品のテストを流す（red / green）
  wait [エピック]                        バージョンを出し、人を待つ（タイムアウトしたら、もう一度）
  sort <none|use-case|behavior|finish> -n <件数> -c "…"   人の言葉を振り分ける
    [--instead]                          …そのステージで応えることの残りと置き換える
  review … --sort <ステージ> --do "…"     会話で受けた言葉を、記録してすぐ振り分ける
  unsay -c "<理由>"                      間違えて記録した、最後の言葉を取り下げる
  ask "<問い>" [--option "…"]… [--loosens]   ふるまいのステージで人に聞く
  withdraw <番号> -c "<理由>"             要らなくなった問いを取り下げる
  settle [--keeps | --loosens]          ふるまいを固定し、本実装へ進む
  reopen -c "<理由>"                     固定したふるまいを直しに戻る`,
  );

async function main(argv: string[]): Promise<number> {
  speak(await languageAt(process.cwd()));
  const [command, ...rest] = argv;
  const beta = await loadBeta();
  const extra = Object.hasOwn(beta?.commands ?? {}, command ?? "")
    ? beta?.commands[command ?? ""]
    : undefined;
  if (extra && !rest.some((x) => x === "-h" || x === "--help")) {
    await extra(await context(process.cwd()), rest);
    return 0;
  }
  const a = rest.findIndex((x) => x === "-a" || x === "--approve");
  if (command === "review" && a >= 0 && (rest[a + 1] ?? "-").startsWith("-"))
    throw new Error(
      t(
        "To approve, name the version you touched (-a <version>, as cupola try tells it)",
        "approve には触ったバージョンが要ります（cupola try が出す -a <バージョン>）",
      ),
    );
  const { values, positionals } = parseArgs({
    args: plain(rest),
    allowPositionals: true,
    options: {
      comment: { type: "string", short: "c" },
      scenario: { type: "string" },
      approve: { type: "string", short: "a" },
      "request-changes": { type: "boolean", short: "r" },
      port: { type: "string" },
      epic: { type: "string", short: "e" },
      number: { type: "string", short: "n" },
      sort: { type: "string" },
      do: { type: "string" },
      instead: { type: "boolean" },
      option: { type: "string", multiple: true },
      yes: { type: "boolean" },
      no: { type: "boolean" },
      loosens: { type: "boolean" },
      keeps: { type: "boolean" },
      "renew-skills": { type: "boolean" },
      language: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (!command || values.help || command === "help" || command === "--help" || command === "-h") {
    console.log([usage(), beta?.usage()].filter((x) => x !== undefined).join("\n\n"));
    return command ? 0 : 1;
  }
  const num = (v: string | undefined, name: string) => {
    if (v === undefined) return undefined;
    if (!/^\d+$/.test(v)) throw new Error(t(`${name} is a number: ${v}`, `${name} は数です: ${v}`));
    return Number(v);
  };
  if (command === "init") {
    await initCommand(process.cwd(), values["renew-skills"] ?? false, values.language);
    return 0;
  }
  if (!(COMMANDS as readonly string[]).includes(command)) {
    console.error(`${t("Unknown command", "知らないコマンド")}: ${command}\n\n${usage()}`);
    return 1;
  }
  mustUse(command as Command, values, positionals.length);
  const epicArg = values.epic ?? (NAMED.has(command) ? positionals[0] : undefined);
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
      return testCommand(ctx, epicArg);
    case "try":
      return tryCommand(ctx, epicArg, num(values.port, "--port"), limit);
    case "review":
      await reviewCommand(ctx, {
        epic: epicArg,
        comment: values.comment,
        scenario: num(values.scenario, "--scenario"),
        approve: values.approve,
        requestChanges: values["request-changes"] ?? false,
        sort: values.sort,
        what: values.do,
      });
      return 0;
    case "unsay":
      await unsayCommand(ctx, epicArg, values.comment);
      return 0;
    case "status":
      await statusCommand(ctx, epicArg);
      return 0;
    case "answer":
      if (values.yes && values.no)
        throw new Error(t("Give either --yes or --no", "--yes と --no はどちらか一つです"));
      await answerCommand(
        ctx,
        values.epic,
        num(positionals[0], t("the question's number", "問いの番号")),
        [...positionals.slice(1), values.comment ?? ""].filter((x) => x !== "").join("\n"),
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
      await withdrawCommand(
        ctx,
        values.epic,
        num(positionals[0], t("the question's number", "問いの番号")),
        values.comment,
      );
      return 0;
    case "sort":
      await sortCommand(
        ctx,
        values.epic,
        positionals[0],
        num(values.number, "-n"),
        values.comment,
        values.instead ?? false,
      );
      return 0;
    case "settle":
      await settleCommand(ctx, epicArg, {
        loosens: values.loosens ?? false,
        keeps: values.keeps ?? false,
      });
      return 0;
    case "reopen":
      await reopenCommand(ctx, epicArg, values.comment);
      return 0;
    case "wait":
      return waitCommand(ctx, epicArg, limit ?? ctx.config.timeout);
    case "merge":
      await mergeCommand(ctx, epicArg);
      return 0;
    default:
      console.error(`${t("Unknown command", "知らないコマンド")}: ${command}\n\n${usage()}`);
      return 1;
  }
}

/** The options each command uses, and how many plain arguments: anything else would be lost unseen. */
const USES: Record<Command, [options: string[], args: number]> = {
  case: [[], Number.POSITIVE_INFINITY],
  epic: [[], 2],
  test: [["epic"], 1],
  try: [["epic", "port"], 1],
  review: [["epic", "comment", "scenario", "approve", "request-changes", "sort", "do"], 1],
  unsay: [["epic", "comment"], 1],
  status: [["epic"], 1],
  answer: [["epic", "comment", "yes", "no"], 2],
  ask: [["epic", "option", "loosens"], 1],
  withdraw: [["epic", "comment"], 1],
  sort: [["epic", "number", "comment", "instead"], 1],
  settle: [["epic", "loosens", "keeps"], 1],
  reopen: [["epic", "comment"], 1],
  wait: [["epic"], 1],
  merge: [["epic"], 1],
};
/** Commands whose plain argument is the epic. */
const NAMED = new Set([
  "test",
  "try",
  "review",
  "status",
  "unsay",
  "settle",
  "reopen",
  "wait",
  "merge",
]);

function mustUse(command: Command, values: Record<string, unknown>, args: number): void {
  const [options, most] = USES[command];
  const unused = Object.keys(values).filter((k) => !options.includes(k));
  if (unused.length > 0)
    throw new Error(
      t(
        `cupola ${command} has no --${unused.join(", --")}`,
        `cupola ${command} に --${unused.join(", --")} はありません`,
      ),
    );
  if (args > most)
    throw new Error(
      t(
        'Too many arguments. Put words with spaces in "…"',
        '余分な引数があります。空白を含む言葉は "…" で囲んでください',
      ),
    );
  if (args > 0 && values.epic !== undefined && NAMED.has(command))
    throw new Error(t("The epic is named twice", "エピックの指定が二つあります"));
}

/** What a person says may begin with "-", as a list does; an option never has a space in it. */
function plain(args: string[]): string[] {
  const out: string[] = [];
  const said: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    const next = args[i + 1];
    const name = {
      "-c": "--comment",
      "--comment": "--comment",
      "--option": "--option",
      "--do": "--do",
    }[arg];
    if (name && next !== undefined && /^-.*\s/s.test(next)) {
      out.push(`${name}=${next}`);
      i++;
    } else if (/^-+\s/.test(arg)) said.push(arg);
    else out.push(arg);
  }
  return said.length > 0 ? [...out, "--", ...said] : out;
}

/** Stops the command and everything it started once its time limit has passed. */
function stopAfter(ms: number, expected: boolean): void {
  const timer = setTimeout(() => {
    const said = t(
      `Stopped: the time limit (${describeDuration(ms)}) has passed`,
      `時間の制限（${describeDuration(ms)}）を過ぎたので止めました`,
    );
    if (expected) console.log(said);
    else
      console.error(
        `cupola: ${said}${t(" (change it with timeout / timeouts in .cupola/config.yaml)", "（.cupola/config.yaml の timeout / timeouts で変えられます）")}`,
      );
    stopAll();
    process.exit(expected ? 0 : 1);
  }, ms);
  timer.unref();
}

// Such as `cupola status | head`: whoever read the output has enough.
process.stdout.on("error", (e: NodeJS.ErrnoException) => {
  if (e.code !== "EPIPE") throw e;
  process.exit(0);
});

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (e: unknown) => {
    console.error(`cupola: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  },
);

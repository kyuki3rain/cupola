#!/usr/bin/env node
import { readFileSync } from "node:fs";
import * as run from "./commands.ts";
import { Refused } from "./adapters.ts";
import { look } from "./epic.ts";
import { Halted, Stop } from "./run.ts";
import { breakAgain, breakIt, letBreak, takeRead } from "./proof.ts";
import { openEpics, openTower, whichEpic } from "./tower.ts";
import { aelHere, quintaelHere, where } from "./where.ts";
import { hear, spoken, wordsOf } from "./words.ts";

const HELP = `cupola — 人のアバウトな要求を、今あるシステムの決まりに組み込む

  init                                使い始める
  status                              どのエピックがどの段にいて、次に何が要るか
  where <決まりの id か言葉>…          決まりや言葉がどこにあるか。ひも付いていない所も出す
  ael <引数>…                          モデルとコードを並べた所で、ael をそのまま動かす（例: ael contract src/a.ts）
  quintael <引数>…                     要件とモデルを見る道具を、そのまま動かす（例: quintael check seat --max-steps 40）
  words                               人の最近の発言

  case < case.md                      ケースを置く
  case <番号>                          ケースを読む
  case move <番号>                     手元に残ったケースを、設定した置き場所へ移す
  epic <番号> <短い名前> [対象…]       エピックを開く。もう一度打つと対象を足せる
  try [エピック]                       捨てるための置き場所を作る
  agree [エピック] "<人の言葉>"         触って合意したことに、合意の印を付ける
  check [エピック]                     今の段で足りない所。要件とモデルも検証し、通れば記録する。あれば終了コード 1
  weave [エピック]                     id の付いた決定をモデルに写す
  scenarios [言葉]…                   今のシナリオを、前提、もし、ならばの形で出す
  build [エピック]                     プロトタイプを捨て、作る AI に渡す物を出す
  test [エピック]                      テストを流し、シナリオにつないだテストが場所ごとに通ったかを見る
  test --all                          エピックと関係なく、今の全部で見る（CI で使う）
  read [エピック] [--all]              シナリオとテストの組を、別の AI が読むために出す。まだの分か、全部
  read [エピック] --answer < 答え       読んだ結果を書く
  break <場所> "<壊した所>"             製品のコードを壊した後に打つ。テストが落ちるかを見て、元に戻す。見逃したら終了コード 1
  break --again                       見逃した壊し方と、直したテストで落ちた壊し方を、もう一度試す
  break --let <番号> "<訳>"            見逃してよい壊し方だったことにする
  pr [エピック]                        枝を送って PR を作る。もうあれば新しくする
  merge [エピック] "<人の言葉>"         ベースブランチにマージして片付ける。検査待ちの後と、もう入っている時は、言葉は要らない

  hear "<言葉>" [--by 名前]            フックで拾えない人の言葉を記録する
  --version                           版と、ビルドした時のコミット
`;

const [command, ...args] = process.argv.slice(2);
const say = (line: string) => console.log(line);
// `| head` で読む側がいなくなっても、後片付けまで進める。
process.stdout.on("error", (e: NodeJS.ErrnoException) => {
  if (e.code !== "EPIPE") throw e;
});

const stdin = () => readFileSync(0, "utf8");
/** `[エピック] "<言葉>"` の形。 */
function epicAndWords(t: ReturnType<typeof openTower>): [string, string] {
  if (args.length === 0 || args.length > 2) throw new Stop(`cupola ${command} [エピック] "<人の言葉>"`);
  return [whichEpic(t, args.length === 2 ? args[0] : undefined), args.at(-1)!];
}
/** `[エピック] ["<言葉>"]` の形。一つだけなら、エピックの名前でなければ言葉。 */
function epicAndMaybeWords(t: ReturnType<typeof openTower>): [string, string | undefined] {
  if (args.length === 2) return epicAndWords(t);
  const one = args[0];
  return one !== undefined && openEpics(t).some((e) => e === one || e.startsWith(`${one}-`)) ? [whichEpic(t, one), undefined] : [whichEpic(t), one];
}

async function main(): Promise<number> {
  if (command === "--version") {
    say(run.version());
    return 0;
  }
  if (!command || command === "help" || command === "--help" || command === "-h") {
    say(HELP);
    return 0;
  }
  if (command === "init") {
    run.init(process.cwd(), say);
    return 0;
  }
  if (command === "hear" && args[0] === "--hook") {
    // 人の会話を止めないように、何があっても黙って通す。
    try {
      const { prompt, cwd } = JSON.parse(stdin()) as { prompt: string; cwd: string };
      hear(openTower(cwd), spoken(prompt), "フック");
    } catch {}
    return 0;
  }
  const t = openTower(process.cwd());
  switch (command) {
    case "status":
      run.status(t, say);
      return 0;
    case "where":
      if (args.length === 0) throw new Stop("cupola where <決まりの id か言葉>…");
      for (const line of where(t, args)) say(line);
      return 0;
    case "ael":
      return aelHere(t, args);
    case "quintael":
      return quintaelHere(t, args);
    case "words":
      for (const w of wordsOf(t).slice(-20)) say(`${w.at.slice(0, 16)} ${w.by ?? ""}${w.via === "手入力" ? "（手入力）" : ""} ${w.text}`);
      return 0;
    case "hear": {
      const at = args.indexOf("--by");
      const by = at < 0 ? undefined : args.splice(at, 2)[1];
      hear(t, args.join(" "), "手入力", by);
      return 0;
    }
    case "case":
      if (args[0] === "move" && args[1]) run.moveCase(t, args[1], say);
      else if (args[0]) run.showCase(t, args[0], say);
      else run.addCase(t, stdin(), say);
      return 0;
    case "epic":
      run.openEpic(t, args[0] ?? "", args[1], args.slice(2), say);
      return 0;
    case "try":
      run.tryOut(t, whichEpic(t, args[0]), say);
      return 0;
    case "agree":
      run.agree(t, ...epicAndWords(t), say);
      return 0;
    case "check":
      return run.check(t, whichEpic(t, args[0]), say) ? 0 : 1;
    case "weave":
      run.weave(t, whichEpic(t, args[0]), say);
      return 0;
    case "scenarios":
      run.scenarios(t, args, say);
      return 0;
    case "read": {
      const answer = args.indexOf("--answer");
      if (answer >= 0) args.splice(answer, 1);
      const all = args.indexOf("--all");
      if (all >= 0) args.splice(all, 1);
      const epic = whichEpic(t, args[0]);
      if (answer >= 0) takeRead(t, epic, stdin(), say);
      else run.read(t, epic, all >= 0, say);
      return 0;
    }
    case "break": {
      const epic = whichEpic(t);
      if (args[0] === "--again") return (await breakAgain(t, look(t, epic), say)) ? 0 : 1;
      if (args[0] === "--let") letBreak(t, epic, Number(args[1]), args[2] ?? "", say);
      else if (args.length === 2) return (await breakIt(t, look(t, epic), args[0]!, args[1]!, say)) ? 0 : 1;
      else throw new Stop('cupola break <場所> "<壊した所>"');
      return 0;
    }
    case "build":
      run.build(t, whichEpic(t, args[0]), say);
      return 0;
    case "test":
      if (args[0] === "--all") return (await run.testAll(t, say)) ? 0 : 1;
      return (await run.test(t, whichEpic(t, args[0]), say)) ? 0 : 1;
    case "merge":
      return run.merge(t, ...epicAndMaybeWords(t), say) ? 0 : 1;
    case "pr":
      run.openPulls(t, whichEpic(t, args[0]), say);
      return 0;
    default:
      throw new Stop(`知らないコマンドです: ${command}\n\n${HELP}`);
  }
}

try {
  process.exitCode = await main();
} catch (e) {
  if (!(e instanceof Stop || e instanceof Refused)) throw e;
  console.error(e.message);
  process.exitCode = e instanceof Halted ? 130 : 2;
}

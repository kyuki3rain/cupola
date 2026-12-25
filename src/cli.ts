#!/usr/bin/env node
import { readFileSync } from "node:fs";
import * as run from "./commands.ts";
import { report } from "./commands.ts";
import { look } from "./epic.ts";
import { Stop } from "./run.ts";
import { openTower, whichEpic } from "./tower.ts";
import { where } from "./where.ts";
import { hear, spoken, wordsOf } from "./words.ts";

const HELP = `cupola — 人のアバウトな要求を、今あるシステムの決まりに組み込む

  init                                使い始める
  status                              どのエピックがどの段にいて、次に何が要るか
  where <決まりの id か言葉>…          決まりや言葉がどこにあるか。ひも付いていない所も出す
  words                               人の最近の発言

  case < case.md                      ケースを置く
  epic <番号> <短い名前> [対象…]       エピックを開く。もう一度打つと対象を足せる
  try [エピック]                       捨てるための置き場所を作る
  agree [エピック] "<人の言葉>"         触って合意したことに、合意の印を付ける
  check [エピック]                     今の段で足りない所。あれば終了コード 1
  weave [エピック]                     タグの付いたシナリオと、id の付いた決定を写す
  build [エピック]                     プロトタイプを捨て、作る AI に渡す物を出す
  test [エピック]                      決まりを使う全部の場所にシナリオを流し、テストを流す
  test --all                          エピックと関係なく、今の全部を流す（CI で使う）
  merge [エピック] "<人の言葉>"         ベースブランチにマージして片付ける

  hear "<言葉>" [--by 名前]            フックで拾えない人の言葉を記録する
`;

const [command, ...args] = process.argv.slice(2);
const say = (line: string) => console.log(line);
process.stdout.on("error", (e: NodeJS.ErrnoException) => process.exit(e.code === "EPIPE" ? 0 : 1));

const stdin = () => readFileSync(0, "utf8");
/** `[エピック] "<言葉>"` の形。 */
function epicAndWords(t: ReturnType<typeof openTower>): [string, string] {
  if (args.length === 0 || args.length > 2) throw new Stop(`cupola ${command} [エピック] "<人の言葉>"`);
  return [whichEpic(t, args.length === 2 ? args[0] : undefined), args.at(-1)!];
}

function main(): number {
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
      run.addCase(t, stdin(), say);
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
    case "check": {
      const l = look(t, whichEpic(t, args[0]));
      for (const line of report(l)) say(line);
      return l.todo.length ? 1 : 0;
    }
    case "weave":
      run.weave(t, whichEpic(t, args[0]), say);
      return 0;
    case "build":
      run.build(t, whichEpic(t, args[0]), say);
      return 0;
    case "test":
      if (args[0] === "--all") return run.testAll(t, say) ? 0 : 1;
      return run.test(t, whichEpic(t, args[0]), say) ? 0 : 1;
    case "merge":
      run.merge(t, ...epicAndWords(t), say);
      return 0;
    default:
      throw new Stop(`知らないコマンドです: ${command}\n\n${HELP}`);
  }
}

try {
  process.exitCode = main();
} catch (e) {
  if (!(e instanceof Stop)) throw e;
  console.error(e.message);
  process.exitCode = 2;
}

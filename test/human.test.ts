import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { commit, component, DECISIONS, edit, HEAD, place, put, RULE, SCENARIOS, setUp } from "./kit.ts";

const WORDS = '    by = "人"\n    words = "金額は関係なし"\n';
const AEL = ".ael/system.k";
const handover = (more: string) => `# x\n\n## 要件\n\n- [AI] 会員の送料。 （理由: ケース） → shipping_fee\n\n${more}## 深掘り\n\n- 無い: 無い\n`;

/** 人の決定 member_any のある web で、合意まで済ませてから、AEL に手を入れて check する。 */
function after(change: (web: string, tree: string) => void, more = "", model = "かかる"): string {
  const { tower, web, cupola } = setUp();
  const type = (f: string) => readFileSync(new URL(`../shared/${f}`, import.meta.url), "utf8");
  const model1 = HEAD + component("app") + RULE + DECISIONS + place("app", "cart", 'impl.symbol("cartFee", file = "cart.mjs")');
  put(web, { [AEL]: model1, ".ael/scenarios.k": SCENARIOS() });
  put(tower, { [`sub/${AEL}`]: HEAD + RULE + DECISIONS.replace("member_any", "sub_any") });
  for (const d of [web, join(tower, "sub")]) {
    spawnSync("ael", ["init"], { cwd: d });
    put(d, { ".ael/ext/decided.k": type("decided.k"), ".ael/ext/scenario.k": type("scenario.k") });
  }
  edit(tower, ".cupola/config.yaml", "projects:\n", "projects:\n  sub: { path: sub }\n");
  commit(web);
  commit(tower);
  cupola(tower, ["case"], "# x\n");
  cupola(tower, ["epic", "1", "x", "web"]);
  const tree = join(tower, ".cupola/worktrees/1-x");
  put(tree, {
    ".cupola/epics/1-x/epic.md": `# x\n\n- ケース: 1\n- 対象: web\n- モデル: ${model}\n\n## すること\n\n- [人] x。 「これでいい」\n`,
    ...(model === "かかる" ? { ".cupola/epics/1-x/handover.md": handover(more) } : {}),
  });
  if (model === "かかる") edit(join(tree, "web"), ".ael/scenarios.k", "会員が100円買う", "会員が200円買う");
  cupola(tower, ["hear", "金額は関係なしで。これでいい"]);
  if (model === "かかる") cupola(tower, ["agree", "これでいい"]);
  change(join(tree, "web"), tree);
  return cupola(tower, ["check"]).out;
}

test("人の決定は、文が同じでも AI の決定に書き換えられない", () => {
  assert.match(after(() => {}), /段 4\/5/, "何も変えなければ通る");
  const toAI = (web: string) => edit(web, AEL, WORDS, '    by = "AI"\n');
  const stopped = /人の決定 member_any「[^」]+」（「金額は関係なし」）を変えています/;
  assert.match(after(toAI), stopped);
  assert.match(after(toAI, "## 決めたこと\n\n- [AI] 会員は、いくら買っても送料を無料にする。 （理由: 分かりやすい） → member_any\n\n"), stopped);
  assert.match(after(toAI, "", "かからない"), /決まり、シナリオ、約束のどれかが変わっています/);
  assert.match(
    after((web) => {
      toAI(web);
      edit(web, AEL, 'Decided("member_any")', 'Decided("member_free")');
    }),
    /人の決定 member_any.*を消しています/,
    "別の id に移しても止まる",
  );
});

test("人の決定を、前の言葉のまま別の中身にも、無しにもできない", () => {
  const line = (head: string, text: string, quote: string) => `## ${head}\n\n- [人] ${text}。 「${quote}」 → member_any\n\n`;
  const move = (web: string) => edit(web, AEL, "会員は、いくら買っても送料を無料にする。", "会員は、3,000円から無料にする。");
  assert.match(after(move, line("決めたこと", "会員は、3,000円から無料にする", "金額は関係なし")), /前と同じ言葉「金額は関係なし」のまま変えています/);
  assert.match(after((web) => edit(web, AEL, DECISIONS.slice(0, DECISIONS.indexOf("decided.Decided(\"line")), ""), line("なくなる決定", "金額の決まりをやめる", "金額は関係なし")), /のまま消しています/);
  const asked = (web: string) => {
    move(web);
    edit(web, AEL, 'words = "金額は関係なし"', 'words = "これでいい"');
  };
  assert.match(after(asked, line("決めたこと", "会員は、3,000円から無料にする", "これでいい")), /段 4\/5/, "新しい言葉があれば変えられる");
  assert.match(after(asked, line("決めたこと", "会員は、2,000円から無料にする", "これでいい")), /決定 member_any の文が、AEL（「会員は、3,000円から無料にする。」）と引き継ぎテキスト/);
});

test("対象でないプロジェクトの変更と、読めない AEL も見逃さない", () => {
  assert.match(after((_, tree) => edit(join(tree, "sub"), AEL, WORDS, '    by = "AI"\n')), /対象でない sub の \.ael が変わっています/);
  const broken = after((web) => edit(web, AEL, 'governs = [ref.requirement("shipping_fee")]', "governs = []"));
  assert.match(broken, /\.ael を読めません[\s\S]*must declare governed entities/);
  assert.doesNotMatch(broken, /を消しています/);
});

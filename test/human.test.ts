import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { commit, component, DECISIONS, edit, HEAD, inModel, place, put, RULE, SCENARIOS, setUp } from "./kit.ts";

const WORDS = '    by = "人"\n    words = "金額は関係なし"\n';
const AEL = ".cupola/models/app/model.k";
const handover = (more: string) => `# x\n\n## 要件\n\n- [AI] 会員の送料。 （理由: ケース） → shipping_fee\n\n${more}## 深掘り\n\n- 無い: 無い\n`;

/** 人の決定 member_any のある web で、合意まで済ませてから、AEL に手を入れて check する。 */
function after(change: (tree: string) => void, more = "", model = "かかる"): string {
  const { tower, cupola } = setUp();
  put(tower, inModel("app", { "model.k": HEAD + component("app") + RULE + DECISIONS + place("app", "cart", 'impl.symbol("cartFee", file = "web/cart.mjs")'), "scenarios.k": SCENARIOS() }));
  commit(tower);
  cupola(tower, ["case"], "# x\n");
  cupola(tower, ["epic", "1", "x", "web"]);
  const tree = join(tower, ".cupola/worktrees/1-x");
  put(tree, {
    ".cupola/epics/1-x/epic.md": `# x\n\n- ケース: 1\n- 対象: web\n- モデル: ${model}\n\n## すること\n\n- [人] x。 「これでいい」\n`,
    ...(model === "かかる" ? { ".cupola/epics/1-x/handover.md": handover(more) } : {}),
  });
  if (model === "かかる") edit(tree, ".cupola/models/app/scenarios.k", "会員が100円買う", "会員が200円買う");
  cupola(tower, ["hear", "金額は関係なしで。これでいい"]);
  if (model === "かかる") cupola(tower, ["agree", "これでいい"]);
  change(tree);
  return cupola(tower, ["check"]).out;
}

test("人の決定は、文が同じでも AI の決定に書き換えられない", () => {
  assert.match(after(() => {}), /段 4\/5/, "何も変えなければ通る");
  const toAI = (tree: string) => edit(tree, AEL, WORDS, '    by = "AI"\n');
  const stopped = /人の決定 member_any「[^」]+」（「金額は関係なし」）を変えています/;
  assert.match(after(toAI), stopped);
  assert.match(after(toAI, "## 決めたこと\n\n- [AI] 会員は、いくら買っても送料を無料にする。 （理由: 分かりやすい） → member_any\n\n"), stopped);
  assert.match(after(toAI, "", "かからない"), /決まり、シナリオ、約束のどれかが変わっています/);
  assert.match(
    after((tree) => {
      toAI(tree);
      edit(tree, AEL, 'Decided("member_any")', 'Decided("member_free")');
    }),
    /人の決定 member_any.*を消しています/,
    "別の id に移しても止まる",
  );
});

test("人の決定を、前の言葉のまま別の中身にも、無しにもできない", () => {
  const line = (head: string, text: string, quote: string) => `## ${head}\n\n- [人] ${text}。 「${quote}」 → member_any\n\n`;
  const move = (tree: string) => edit(tree, AEL, "会員は、いくら買っても送料を無料にする。", "会員は、3,000円から無料にする。");
  assert.match(after(move, line("決めたこと", "会員は、3,000円から無料にする", "金額は関係なし")), /前と同じ言葉「金額は関係なし」のまま変えています/);
  assert.match(after((tree) => edit(tree, AEL, DECISIONS.slice(0, DECISIONS.indexOf("decided.Decided(\"line")), ""), line("なくなる決定", "金額の決まりをやめる", "金額は関係なし")), /のまま消しています/);
  const asked = (tree: string) => {
    move(tree);
    edit(tree, AEL, 'words = "金額は関係なし"', 'words = "これでいい"');
  };
  assert.match(after(asked, line("決めたこと", "会員は、3,000円から無料にする", "これでいい")), /段 4\/5/, "新しい言葉があれば変えられる");
  assert.match(after(asked, line("決めたこと", "会員は、2,000円から無料にする", "これでいい")), /決定 member_any の文が、AEL（「会員は、3,000円から無料にする。」）と引き継ぎテキスト/);
});

test("読めないモデルも見逃さない", () => {
  const broken = after((tree) => edit(tree, AEL, 'governs = [ref.requirement("shipping_fee")]', "governs = []"));
  assert.match(broken, /モデルを読めません[\s\S]*must declare governed entities/);
  assert.doesNotMatch(broken, /を消しています/);
});

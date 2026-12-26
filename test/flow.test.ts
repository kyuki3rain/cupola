import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { BINDS, commit, component, edit, git, HANDOVER, HEAD, place, put, read, RULE, SCENARIOS, setUp } from "./kit.ts";

test("ケースからマージまで一周する", () => {
  const { tower, web, cupola } = setUp();
  const ok = (dir: string, args: string[], input?: string) => {
    const r = cupola(dir, args, input);
    assert.equal(r.code, 0, `${args.join(" ")}\n${r.out}`);
    return r.out;
  };
  const say = (prompt: string) => ok(tower, ["hear", "--hook"], JSON.stringify({ prompt, cwd: tower }));
  const todo = (what: RegExp) => {
    const r = cupola(tower, ["check"]);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, what);
  };
  const pin = (dir: string) => spawnSync("ael", ["pin"], { cwd: dir, env: { ...process.env, AEL_NO_DAEMON: "1" } });

  say("会員なら送料タダにしたいんだけど、どう？");
  ok(tower, ["case"], "# 会員の送料を無料にしたい\n\n## 元の一言\n\n> 会員なら送料タダにしたい\n");
  assert.match(ok(tower, ["status"]), /ケース 1「会員の送料を無料にしたい」 まだ/);
  assert.match(ok(tower, ["where", "5000"]), /confirm\.mjs:2/);
  ok(tower, ["epic", "1", "member-shipping", "web"]);
  const tree = join(tower, ".cupola/worktrees/1-member-shipping");
  const app = join(tree, "web");
  const dir = ".cupola/epics/1-member-shipping";
  assert.ok(!existsSync(join(tower, ".cupola/cases/1.md")), "ケースはエピックと一緒に届く");
  put(tree, {
    [`${dir}/epic.md`]: "# 会員の送料を無料にする\n\n- ケース: 1\n- 対象: web\n- モデル: かかる\n\n## すること\n\n- [人] 会員の送料を無料にする。 「会員なら送料タダにしたい」\n",
  });

  // 触る。シナリオは、決まりがまだ無くても書ける
  ok(tower, ["try"]);
  assert.ok(existsSync(`${tree}-try/web/cart.mjs`));
  put(tree, { [`${dir}/handover.md`]: HANDOVER });
  todo(/「金額は関係なし」が、人の発言に見つかりません/);
  say("金額は関係なしで");
  todo(/理由「会員の得を分かりやすくしたい」が、人の発言に見つかりません/);
  say("会員の得を分かりやすくしたいから");
  todo(/シナリオがありません/);
  put(app, { ".ael/scenarios.k": SCENARIOS("") });
  todo(/合意を cupola agree/);
  assert.equal(cupola(tower, ["agree", "いいね"]).code, 2, "言っていない合意は書けない");
  say("うん、いいね。");
  ok(tower, ["agree", "いいね"]);

  // 組み込む
  todo(/シナリオ member_free（web）に、守る決まり（keeps）がありません/);
  assert.equal(cupola(tower, ["build"]).code, 2);
  put(app, {
    ".ael/system.k": HEAD + component("app") + RULE + place("app", "cart", 'impl.symbol("cartFee", file = "cart.mjs")') + place("app", "confirm", 'impl.symbol("confirmFee", file = "confirm.mjs")'),
    ".ael/scenarios.k": SCENARIOS(),
  });
  edit(tree, `${dir}/handover.md`, "→ member_sees_free", "→ member_any");
  assert.match(cupola(tower, ["weave"]).out, /決定 member_any を指す行が二つ以上あります/);
  assert.ok(!existsSync(join(app, ".ael/decisions.k")), "写す前に止まる");
  edit(tree, `${dir}/handover.md`, "→ member_any\n\n", "→ member_sees_free\n\n");
  assert.match(cupola(tower, ["weave"]).out, /決定 member_any → web/);
  assert.match(read(app, ".ael/decisions.k"), /rationale = "会員の得を分かりやすくしたい"\n +by = "人"\n +words = "金額は関係なし"/);
  todo(/「深掘り」に書いて/);
  edit(tree, `${dir}/handover.md`, "\n## 合意", "\n## 深掘り\n\n- 境目: 4,999円は500円\n\n## 合意");
  assert.match(ok(tree, ["where", "shipping_fee"]), /シナリオ member_free: 会員は無料[\s\S]*場所 web の app::confirm（confirm\.mjs:1-4）/);
  todo(/まだ実装の変更がありません/);

  // 作り直す
  const brief = ok(tower, ["build"]);
  assert.match(brief, /member_free: 会員は無料\n  前提 会員が100円買う\n  ならば 送料は0円/);
  assert.match(brief, /app::confirm「confirm」confirm\.mjs#confirmFee\n  テストが要る: guest_from_5000、member_free/);
  assert.ok(!existsSync(`${tree}-try`), "プロトタイプは捨てる");
  edit(app, "cart.mjs", "cartFee(total) {\n", "cartFee(total, member) {\n  if (member) return 0;\n");
  edit(app, "confirm.mjs", "confirmFee(total) {\n", "confirmFee(total, member) {\n  if (member) return 0;\n");
  put(app, {
    "fee.test.mjs": `import assert from "node:assert/strict";
import { test } from "node:test";
import { cartFee } from "./cart.mjs";
import { confirmFee } from "./confirm.mjs";
test("cart is free for members", () => assert.equal(cartFee(100, true), 0));
test("cart is free for guests from 5,000", () => assert.equal(cartFee(5000, false), 0));
test("confirm is free for members", () => assert.ok(confirmFee(100, true) !== undefined));
`,
  });
  const at = (name: string, where: string) => `impl.symbol("${name}", "fee.test.mjs", "${where}")`;
  const binds = {
    member_free: [at("cart_is_free_for_members", "app::cart"), at("confirm_is_free_for_members", "app::confirm")],
    guest_from_5000: [at("cart_is_free_for_guests_from_5_000", "app::cart")],
  };
  put(app, { ".ael/tests.k": BINDS(binds) });
  todo(/場所 app::confirm に、テストの無いシナリオがあります: guest_from_5000/);

  put(app, { ".ael/tests.k": BINDS({ ...binds, member_free: [at("cart_is_free_for_members", "app::cart"), at("cart_is_free_for_members", "app::confirm")] }) });
  todo(/同じテスト .*cart_is_free_for_members をいくつもの場所につないでいます/);

  // 確認画面は > で、5,000円ちょうどが違う
  edit(app, "fee.test.mjs", 'test("confirm is', 'test("confirm is free for guests from 5,000", () => assert.equal(confirmFee(5000, false), 0));\ntest("confirm is');
  put(app, { ".ael/tests.k": BINDS({ ...binds, guest_from_5000: [...binds.guest_from_5000, at("confirm_is_free_for_guests_from_5_000", "app::confirm")] }) });
  const red = cupola(tower, ["test"]);
  assert.equal(red.code, 1);
  assert.match(red.out, /✓ web の app::cart: シナリオ 2 件/);
  assert.match(red.out, /✗ web の app::confirm: 「会員でない人は5,000円から無料」のテスト .*が落ちました[\s\S]*500 !== 0/);
  edit(app, "confirm.mjs", "> 5000", ">= 5000");
  ok(tower, ["test"]);
  todo(/段 5\/5[\s\S]*別の AI が読んでいません: 4 組/);

  // 別の AI が読む
  commit(tree);
  commit(app);
  const pairs = ok(tower, ["read"]);
  const number = /(\d+)\. app::confirm「confirm」 ← web\/fee\.test\.mjs:\d+ fee\.test\.mjs#confirm_is_free_for_members/.exec(pairs)![1]!;
  ok(tower, ["read", "--answer"], [1, 2, 3, 4].map((n) => (String(n) === number ? `${n} 違う 0円かを比べていない` : `${n} 合う`)).join("\n"));
  todo(/member_free（app::confirm）のテスト .* が、シナリオと合っていません: 0円かを比べていない/);

  // わざと壊す。甘いテストは見逃し、直すと落ちる
  const bad = () => edit(app, "confirm.mjs", "if (member) return 0;", "if (member) return 1;");
  bad();
  const missed = cupola(tower, ["break", "app::confirm", "会員から1円取る"]);
  assert.equal(missed.code, 1);
  assert.match(missed.out, /✗ app::confirm につないだテストは、どれも落ちません[\s\S]*元に戻しました/);
  assert.match(read(app, "confirm.mjs"), /return 0;\n  if/);
  todo(/壊し方 1「会員から1円取る」（app::confirm）を、つないだテストが見逃しました/);
  edit(app, "fee.test.mjs", "assert.ok(confirmFee(100, true) !== undefined)", "assert.equal(confirmFee(100, true), 0)");
  assert.match(cupola(tower, ["break", "--again"]).out, /コミットし、cupola test を通して/);
  commit(app);
  ok(tower, ["test"]);
  assert.match(ok(tower, ["read"]), /\n1\. app::confirm[^\n]*\s*$/, "直した組だけを読み直す");
  ok(tower, ["read", "--answer"], "1. 合う");
  assert.match(ok(tower, ["break", "--again"]), /✓ app::confirm のテストが落ちました: member_free/);
  todo(/落ちるのを見ていない組: app::cart（guest_from_5000、member_free）、app::confirm（guest_from_5000）/);
  edit(app, "cart.mjs", "total >= 5000", "total > 5000");
  assert.match(ok(tower, ["break", "app::cart", "ちょうどを外す"]), /✓ app::cart のテストが落ちました: guest_from_5000/);
  const crack = (place: string, file: string, from: string, to: string) => {
    edit(app, file, from, to);
    return ok(tower, ["break", place, `${file} の ${from}`]);
  };
  crack("app::cart", "cart.mjs", "if (member) return 0;", "");
  crack("app::confirm", "confirm.mjs", ">= 5000", "> 5000");
  assert.match(ok(tower, ["break", "--again"]), /もう一度試す壊し方はありません/);
  edit(app, "cart.mjs", "export function", "export funtion");
  assert.match(cupola(tower, ["break", "app::cart", "文法の間違い"]).out, /通ったテストが一つもありません/);
  assert.equal(git(app, "status", "--porcelain"), "", "動かない壊し方も元に戻す");
  assert.match(ok(tower, ["check"]), /段 5\/5/);
  edit(web, "cart.mjs", "return", "/* 書きかけ */ return");
  todo(/web の main に、コミットしていない変更があります.*cart\.mjs/);
  git(web, "checkout", "cart.mjs");

  // ael.pins は置かなくてよい。置いたなら、ずれを見る
  pin(app);
  edit(app, "fee.test.mjs", "assert.equal(confirmFee(100, true), 0)", "assert.ok(true)");
  todo(/drift\/verifier-modified/);
  git(app, "checkout", "fee.test.mjs");
  git(app, "clean", "-fdq", ".ael");
  assert.match(ok(tower, ["check"]), /段 5\/5/);

  // 合意したシナリオを後から変えると、触る所に戻る
  edit(app, ".ael/scenarios.k", "100円買う", "200円買う");
  todo(/合意の後で/);
  assert.match(cupola(tower, ["agree", "いいね"]).out, /今の中身を見る前の言葉です/, "前の合意の言葉は使い回せない");
  edit(app, ".ael/scenarios.k", "200円買う", "100円買う");

  // 届ける
  assert.equal(cupola(tower, ["merge", "マージして"]).code, 2);
  say("マージして！");
  assert.match(ok(tower, ["check"]), /web で変わった所: .*cart\.mjs \+\d+ -\d+/);
  ok(tower, ["merge", "マージして"]);
  assert.match(read(web, "confirm.mjs"), />= 5000/);
  assert.ok(!existsSync(tree));
  assert.equal(git(tower, "branch", "--list", "epic/*"), "");
  assert.match(git(tower, "log", "-1", "--format=%B"), /触った時: 「いいね」\nマージ: 「マージして」/);
  assert.match(ok(tower, ["test", "--all"]), /✓ web の app::confirm: シナリオ 2 件/);
  assert.match(ok(tower, ["scenarios", "会員は"]), /member_free: 会員は無料/);
});

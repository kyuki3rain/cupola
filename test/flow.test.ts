import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { commit, component, edit, git, HANDOVER, HEAD, place, put, read, RULE, setUp } from "./kit.ts";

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

  say("会員なら送料タダにしたいんだけど、どう？");
  ok(tower, ["case"], "# 会員の送料を無料にしたい\n\n## 元の一言\n\n> 会員なら送料タダにしたい\n");
  assert.match(ok(tower, ["status"]), /ケース 1「会員の送料を無料にしたい」 まだ/);
  assert.match(ok(tower, ["where", "5000"]), /confirm\.mjs:2/);
  ok(tower, ["epic", "1", "member-shipping", "web"]);
  const tree = join(tower, ".cupola/worktrees/1-member-shipping");
  const dir = ".cupola/epics/1-member-shipping";
  assert.ok(!existsSync(join(tower, ".cupola/cases/1.md")), "ケースはエピックと一緒に届く");
  put(tree, {
    [`${dir}/epic.md`]: "# 会員の送料を無料にする\n\n- ケース: 1\n- 対象: web\n- モデル: かかる\n\n## すること\n\n- [人] 会員の送料を無料にする。 「会員なら送料タダにしたい」\n",
  });

  // 触る
  ok(tower, ["try"]);
  assert.ok(existsSync(`${tree}-try/web/cart.mjs`));
  put(tree, { [`${dir}/handover.feature`]: HANDOVER });
  todo(/「金額は関係なし」が、人の発言に見つかりません/);
  say("金額は関係なしで");
  todo(/理由「会員の得を分かりやすくしたい」が、人の発言に見つかりません/);
  say("会員の得を分かりやすくしたいから");
  todo(/合意を cupola agree/);
  assert.equal(cupola(tower, ["agree", "いいね"]).code, 2, "言っていない合意は書けない");
  say("うん、いいね。");
  ok(tower, ["agree", "いいね"]);

  // 組み込む
  todo(/シナリオ「会員は無料」がまだ/);
  assert.equal(cupola(tower, ["build"]).code, 2);
  put(join(tree, "web"), {
    ".ael/system.k": HEAD + component("app") + RULE + place("app", "cart", 'impl.symbol("cartFee", file = "cart.mjs")') + place("app", "confirm", 'impl.symbol("confirmFee", file = "confirm.mjs")'),
  });
  edit(tree, `${dir}/handover.feature`, "→ member_sees_free", "→ member_any");
  const twice = cupola(tower, ["weave"]);
  assert.equal(twice.code, 2);
  assert.match(twice.out, /決定 member_any を指す行が二つ以上あります/);
  assert.ok(!existsSync(join(tree, ".cupola/features/shipping_fee.feature")), "写す前に止まる");
  edit(tree, `${dir}/handover.feature`, "→ member_any\n\n", "→ member_sees_free\n\n");
  const woven = cupola(tower, ["weave"]).out;
  assert.match(woven, /シナリオ「会員は無料」 → shipping_fee\.feature/);
  assert.match(woven, /決定 member_any → web/);
  assert.match(read(tree, "web/.ael/decisions.k"), /rationale = "会員の得を分かりやすくしたい"\n +by = "人"\n +words = "金額は関係なし"/);
  edit(tree, "web/.ael/decisions.k", 'rationale = "会員の得を分かりやすくしたい"', 'rationale = "理由は聞いていない。"');
  todo(/決定 member_any の rationale が、引き継ぎテキストにある本人の理由/);
  edit(tree, "web/.ael/decisions.k", '理由は聞いていない。"\n    by = "人"\n    words = "金額', '会員の得を分かりやすくしたい"\n    by = "人"\n    words = "金額');
  todo(/「深掘り:」に書いて/);
  edit(tree, `${dir}/handover.feature`, "  合意:", "  深掘り:\n  - 境目: 4,999円は500円\n\n  合意:");
  assert.match(ok(tree, ["where", "shipping_fee"]), /場所 web の app::confirm（confirm\.mjs:1-4）/);

  todo(/まだ実装の変更がありません/);

  // 作り直す。確認画面は > で、5,000円ちょうどが違う
  assert.match(ok(tower, ["build"]), /app::confirm/);
  assert.ok(!existsSync(`${tree}-try`), "プロトタイプは捨てる");
  edit(join(tree, "web"), "cart.mjs", "cartFee(total) {\n", "cartFee(total, member) {\n  if (member) return 0;\n");
  edit(join(tree, "web"), "confirm.mjs", "confirmFee(total) {\n", "confirmFee(total, member) {\n  if (member) return 0;\n");
  const red = cupola(tower, ["test"]);
  assert.equal(red.code, 1);
  assert.match(red.out, /✓ web の app::cart: 2 件/);
  assert.match(red.out, /✗ web の app::confirm: 会員でない人は5,000円から無料: failed\n +送料が 500/);
  edit(join(tree, "web"), "confirm.mjs", "> 5000", ">= 5000");
  ok(tower, ["test"]);
  todo(/pin\/needs-update/);
  git(join(tree, "web"), "add", "-A");
  assert.ok(existsSync(join(tree, "web/.ael")));
  const { spawnSync } = process.getBuiltinModule("node:child_process");
  spawnSync("ael", ["pin"], { cwd: join(tree, "web"), env: { ...process.env, AEL_NO_DAEMON: "1" } });
  ok(tower, ["test"]);
  todo(/段 5\/5[\s\S]*エピックにコミットしていない変更があります/);
  commit(tree);
  commit(join(tree, "web"));
  assert.match(ok(tower, ["check"]), /段 5\/5/);
  edit(web, "place.mjs", "console.log", "/* 書きかけ */ console.log");
  todo(/web の main に、コミットしていない変更があります.*place\.mjs/);
  git(web, "checkout", "place.mjs");

  // 合意したシナリオを後から変えると、触る所に戻る
  edit(tree, `${dir}/handover.feature`, "100円買う", "200円買う");
  todo(/合意の後で/);
  assert.match(cupola(tower, ["agree", "いいね"]).out, /今の中身を見る前の言葉です/, "前の合意の言葉は使い回せない");
  edit(tree, `${dir}/handover.feature`, "200円買う", "100円買う");

  // 届ける
  assert.equal(cupola(tower, ["merge", "マージして"]).code, 2);
  say("マージして！");
  assert.match(ok(tower, ["check"]), /web で変わった所: cart\.mjs \+\d+ -\d+/);
  ok(tower, ["merge", "マージして"]);
  assert.match(read(web, "confirm.mjs"), />= 5000/);
  assert.ok(existsSync(join(tower, ".cupola/features/shipping_fee.feature")));
  assert.ok(!existsSync(tree));
  assert.equal(git(tower, "branch", "--list", "epic/*"), "");
  assert.match(git(tower, "log", "-1", "--format=%B"), /触った時: 「いいね」\nマージ: 「マージして」/);
  assert.match(ok(tower, ["test", "--all"]), /✓ web の app::confirm: 2 件/);
});

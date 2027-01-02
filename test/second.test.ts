import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { commit, component, DECISIONS, edit, HEAD, inModel, place, put, RULE, SCENARIOS, setUp, SHARED, sharing } from "./kit.ts";

test("二周目: 人の決定、頼まれていないシナリオ、ほかのプロジェクトも使う決まり", () => {
  const { tower, cupola } = setUp();
  put(tower, inModel("fee", { "model.k": HEAD + SHARED + sharing(RULE + DECISIONS), "scenarios.k": sharing(SCENARIOS()) }));
  put(tower, inModel("order", { "model.k": HEAD + sharing(component("app") + place("app", "cart", 'impl.symbol("cartFee", file = "web/cart.mjs")')) }));
  put(tower, inModel("mail", { "model.k": HEAD + sharing(component("mail") + place("mail", "line", 'impl.symbol("shipping_line", file = "mail/mail.py")')) }));
  commit(tower);
  const ok = (dir: string, args: string[], input?: string) => {
    const r = cupola(dir, args, input);
    assert.equal(r.code, 0, `${args.join(" ")}\n${r.out}`);
    return r.out;
  };
  const todo = (what: RegExp) => assert.match(cupola(tower, ["check"]).out, what);
  assert.match(ok(tower, ["where", "shipping_fee"]), /約束 fee_rule: .*（受け持つ: fee、使う: app、mail）[\s\S]*場所 mail の mail::line（mail\.py:4-5）/);

  ok(tower, ["case"], "# 会員も1,000円から\n");
  ok(tower, ["epic", "1", "member-line", "web"]);
  const next = join(tower, ".cupola/worktrees/1-member-line");
  const nextDir = ".cupola/epics/1-member-line";
  put(next, {
    [`${nextDir}/epic.md`]: "# 会員も1,000円から\n\n- ケース: 1\n- 対象: web\n- モデル: かかる\n\n## すること\n\n- [人] 会員も1,000円からにする。 「会員も1,000円から」\n",
    [`${nextDir}/handover.md`]: `# 会員も1,000円から\n\n## 要件\n\n- [AI] 会員も1,000円から無料。 （理由: ケースの通り） → shipping_fee\n\n## 深掘り\n\n- 無い: 無い\n`,
  });
  ok(tower, ["hear", "会員も1,000円からにして。これでいい"]);
  todo(/人が触って確かめるシナリオがありません/);
  const [model, scenarios] = [".cupola/models/fee/model.k", ".cupola/models/fee/scenarios.k"];
  edit(next, scenarios, 'title = "会員は無料"\n    given = ["会員が100円買う"]', 'title = "会員は1,000円から無料"\n    given = ["会員が1,000円買う"]');
  todo(/合意を cupola agree/);
  ok(tower, ["agree", "これでいい"]);
  edit(next, model, "会員は送料が無料。", "会員は1,000円以上で無料。");
  edit(next, model, "会員は、いくら買っても送料を無料にする。", "会員は、1,000円以上で無料にする。");
  edit(next, model, "5,000円ちょうどは無料に含める。", "ちょうどの金額は無料に含める。");
  todo(/変えた決まり shipping_fee、シナリオ member_free を mail も使っています/);
  todo(/人の決定 member_any「会員は、いくら買っても送料を無料にする。」（「金額は関係なし」）を変えています/);
  todo(/・AI の決定を変えました: line_included/);
  todo(/・決まりを変えましたが、変えていないシナリオがあります.*「会員でない人は5,000円から無料」/);

  // ほかの道具で変えるプロジェクトは、対象にしない
  edit(tower, ".cupola/config.yaml", "path: ../mail", "path: ../mail, by: bessemer");
  assert.match(cupola(tower, ["epic", "1", "mail"]).out, /mail は bessemer で変えるプロジェクトです/);
  edit(tower, ".cupola/config.yaml", ", by: bessemer", "");
  ok(tower, ["epic", "1", "mail"]);
  assert.doesNotMatch(cupola(tower, ["check"]).out, /も使っています/);
});

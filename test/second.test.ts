import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { commit, component, DECISIONS, edit, HEAD, place, put, read, RULE, SCENARIOS, setUp } from "./kit.ts";

test("二周目: 人の決定、頼まれていないシナリオ、ほかのプロジェクトの同じ決まり", () => {
  const { tower, web, mail, cupola } = setUp();
  put(web, { ".ael/system.k": HEAD + component("app") + RULE + DECISIONS + place("app", "cart", 'impl.symbol("cartFee", file = "cart.mjs")'), ".ael/scenarios.k": SCENARIOS() });
  put(mail, { ".ael/system.k": HEAD + component("mail") + RULE + DECISIONS + place("mail", "line", 'impl.symbol("shipping_line", file = "mail.py")'), ".ael/scenarios.k": SCENARIOS() });
  const type = (f: string) => readFileSync(new URL(`../shared/${f}`, import.meta.url), "utf8");
  for (const d of [web, mail]) {
    spawnSync("ael", ["init"], { cwd: d });
    put(d, { ".ael/ext/decided.k": type("decided.k"), ".ael/ext/scenario.k": type("scenario.k") });
    commit(d);
  }
  const ok = (dir: string, args: string[], input?: string) => {
    const r = cupola(dir, args, input);
    assert.equal(r.code, 0, `${args.join(" ")}\n${r.out}`);
    return r.out;
  };
  const todo = (what: RegExp) => assert.match(cupola(tower, ["check"]).out, what);
  assert.match(ok(tower, ["where", "shipping_fee"]), /場所 mail の mail::line（mail\.py:4-5）/);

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
  const at = join(next, "web");
  edit(at, ".ael/scenarios.k", 'title = "会員は無料"\n    given = ["会員が100円買う"]', 'title = "会員は1,000円から無料"\n    given = ["会員が1,000円買う"]');
  todo(/合意を cupola agree/);
  ok(tower, ["agree", "これでいい"]);
  edit(join(next, "web"), ".ael/system.k", "会員は送料が無料。", "会員は1,000円以上で無料。");
  edit(join(next, "web"), ".ael/system.k", "会員は、いくら買っても送料を無料にする。", "会員は、1,000円以上で無料にする。");
  edit(join(next, "web"), ".ael/system.k", "5,000円ちょうどは無料に含める。", "ちょうどの金額は無料に含める。");
  todo(/変えたシナリオ member_free を mail も使っています/);
  todo(/人の決定 member_any「会員は、いくら買っても送料を無料にする。」（「金額は関係なし」）を変えています/);
  todo(/・AI の決定を変えました: line_included/);
  todo(/・決まりを変えましたが、変えていないシナリオがあります.*「会員でない人は5,000円から無料」/);
  todo(/決定 member_any の中身が web と mail で違います/);
  todo(/変えた決まり shipping_fee を mail も使っています/);

  // ほかの道具で変えるプロジェクトなら、止めずに知らせ、対象にもしない
  const config = read(tower, ".cupola/config.yaml");
  put(tower, { ".cupola/config.yaml": config.replace("path: ../mail", "path: ../mail, by: bessemer") });
  const told = cupola(tower, ["check"]).out;
  assert.match(told, /・変えた決まり shipping_fee と同じ名前が mail（bessemer）にもあり、文が違います/);
  assert.doesNotMatch(told, /✗ .*mail/);
  assert.match(cupola(tower, ["epic", "1", "mail"]).out, /mail は bessemer で変えるプロジェクトです/);
  put(tower, { ".cupola/config.yaml": config });

  // 対象に足すと、二つの文が揃うまで通らない
  ok(tower, ["epic", "1", "mail"]);
  todo(/決まり shipping_fee の文が web と mail で違います/);
  todo(/シナリオ member_free の文が web と mail で違います/);

  // 場所ごとのテストの漏れ: もう一つのプロジェクトにシナリオを置き忘れる
  put(join(next, "mail"), { ".ael/scenarios.k": "import ael.ref\nimport ext.scenario\n" });
  todo(/シナリオ member_free の決まりを mail も使っていますが、そこにシナリオがありません/);
});

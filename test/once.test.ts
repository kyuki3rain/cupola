/** 小さな変更: 範囲もプロトタイプも挟まず、出来上がりを一度触って終わる。 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { BINDS, commit, component, DECISIONS, edit, git, HEAD, inModel, place, put, read, RULE, SCENARIOS, setUp, SHARED, sharing } from "./kit.ts";

const WEB = `import assert from "node:assert/strict";
import { test } from "node:test";
import { placeOrder } from "./order.mjs";
test("member free", () => assert.equal(placeOrder(100, true).fee, 0));
test("guest from 5000", () => assert.equal(placeOrder(5000, false).fee, 0));
`;
const MAIL = `from mail import line

def test_member():
    assert line({"total": 100, "fee": 0}) == "無料"

def test_guest():
    assert line({"total": 5000, "fee": 0}) == "無料"
`;

test("小さな変更は「いいね、入れて」の一言で終わる", () => {
  const { tower, web, mail, cupola } = setUp();
  put(web, {
    "order.mjs": `export const placeOrder = (total, member) => ({ total, member, fee: member || total >= 5000 ? 0 : 500 });\n`,
    "web.test.mjs": WEB,
  });
  put(mail, {
    ".gitignore": "__pycache__/\n",
    "mail.py": `def line(order):\n    order["total"]\n    return "無料" if order["fee"] == 0 else f"{order['fee']}円"\n`,
    "test_mail.py": MAIL,
  });
  put(tower, inModel("fee", { "model.k": HEAD + SHARED + sharing(RULE + DECISIONS), "scenarios.k": sharing(SCENARIOS()) }));
  put(tower, inModel("order", {
    "model.k": HEAD + sharing(component("app") + place("app", "order", 'impl.symbol("placeOrder", file = "web/order.mjs")')),
    "tests.k": BINDS({ member_free: ['impl.symbol("member_free", "web/web.test.mjs", "app::order")'], guest_from_5000: ['impl.symbol("guest_from_5000", "web/web.test.mjs", "app::order")'] }),
  }));
  put(tower, inModel("mail", {
    "model.k": HEAD + sharing(component("mail") + place("mail", "line", 'impl.symbol("line", file = "mail/mail.py")')),
    "tests.k": BINDS({ member_free: ['impl.symbol("test_member", "mail/test_mail.py", "mail::line")'], guest_from_5000: ['impl.symbol("test_guest", "mail/test_mail.py", "mail::line")'] }),
  }));
  for (const d of [web, mail, tower]) commit(d);
  const ok = (args: string[], input?: string) => {
    const r = cupola(tower, args, input);
    assert.equal(r.code, 0, `${args.join(" ")}\n${r.out}`);
    return r.out;
  };
  const say = (prompt: string) => ok(["hear", "--hook"], JSON.stringify({ prompt, cwd: tower }));
  assert.match(ok(["test", "--all"]), /✓ mail の mail::line: シナリオ 2 件/);

  say("会員でない人の送料、400円にして");
  ok(["case"], "# 送料を400円に\n\n## 元の一言\n\n> 会員でない人の送料、400円にして\n");
  ok(["epic", "1", "fee-400", "web"]);
  const tree = join(tower, ".cupola/worktrees/1-fee-400");
  const app = join(tree, "web");
  const dir = ".cupola/epics/1-fee-400";
  put(tree, {
    [`${dir}/epic.md`]: "# 送料を400円に\n\n- ケース: 1\n- 対象: web\n- モデル: かかる\n- プロトタイプ: 作らない\n\n## すること\n\n- [人] 会員でない人の送料を400円にする。 「会員でない人の送料、400円にして」\n",
    [`${dir}/handover.md`]: "# 送料を400円に\n\n## 要件\n\n- [人] 会員でない人の送料を400円にする。 「会員でない人の送料、400円にして」 → fee_400\n\n## 深掘り\n\n- 境目: 5,000円ちょうどは今のまま無料\n",
  });
  const todo = (what: RegExp) => assert.match(cupola(tower, ["check"]).out, what);
  todo(/段 2\/5: 組み込む[\s\S]*人が触って確かめるシナリオがありません/);
  const at = (f: string) => `.ael/${f}.k`;
  edit(tree, at("fee/scenarios"), `scenario.Scenario("guest_from_5000")`, `scenario.Scenario("guest_pays_400") {\n    title = "会員でない人は400円"\n    given = ["会員でない人が100円買う"]\n    then = ["送料は400円"]\n    keeps = [ref.invariant("shipping_fee")]\n}\nscenario.Scenario("guest_from_5000")`);
  edit(tree, at("fee/model"), "それより下は500円かかる", "それより下は400円かかる");
  todo(/変えた決まり shipping_fee、シナリオ guest_pays_400 を mail も使っています/);
  ok(["epic", "1", "mail"]);
  const post = join(tree, "mail");
  ok(["weave"]);
  todo(/段 4\/5: 作り直す/);
  edit(app, "order.mjs", "500 }", "400 }");
  put(app, { "web.test.mjs": `${WEB}test("guest pays 400", () => assert.equal(placeOrder(100, false).fee, 400));\n` });
  edit(tree, at("order/tests"), 'impl.Bind(ref.constraint("member_free"))', 'impl.Bind(ref.constraint("guest_pays_400")) { verified_by = [impl.symbol("guest_pays_400", "web/web.test.mjs", "app::order")] }\nimpl.Bind(ref.constraint("member_free"))');
  put(post, { "test_mail.py": `${MAIL}\ndef test_pays():\n    assert line({"total": 100, "fee": 400}) == "400円"\n` });
  edit(tree, at("mail/tests"), 'impl.Bind(ref.constraint("member_free"))', 'impl.Bind(ref.constraint("guest_pays_400")) { verified_by = [impl.symbol("test_pays", "mail/test_mail.py", "mail::line")] }\nimpl.Bind(ref.constraint("member_free"))');
  edit(post, "mail.py", "def line", "# 送料の一行\ndef line");
  assert.match(ok(["test"]), /✓ mail の mail::line: シナリオ 3 件/);

  commit(app);
  commit(post);
  commit(tree);
  const pairs = ok(["read"]).match(/^\d+\. \w+::/gm)!;
  ok(["read", "--answer"], pairs.map((_, i) => `${i + 1} 合う`).join("\n"));
  edit(app, "order.mjs", "400 }", "500 }");
  ok(["break", "app::order", "400円を500円に戻す"]);
  edit(post, "mail.py", "{order['fee']}円", "0円");
  ok(["break", "mail::line", "金額を出さない"]);
  assert.match(ok(["check"]), /段 5\/5[\s\S]*「いいね、入れて」/);

  // 「いいね」だけではマージしない。中身が変わったら、前の言葉は使えない
  say("いいね");
  assert.match(cupola(tower, ["merge", "いいね"]).out, /マージしてよいとまでは言っていません/);
  say("いいね、入れて");
  edit(app, "order.mjs", "export const", "// 送料\nexport const");
  commit(app);
  ok(["test"]);
  assert.match(cupola(tower, ["merge", "いいね、入れて"]).out, /今の中身を見る前の言葉です/);
  say("うん、いいね。入れて");
  // ほかの変更がベースブランチに入っても、見せた中身が同じなら聞き直さない
  put(web, { "README.md": "web\n" });
  commit(web);
  git(app, "merge", "-q", "--no-edit", "main");
  ok(["test"]);
  ok(["merge", "いいね。入れて"]);
  assert.match(read(web, "order.mjs"), /400/);
  assert.match(read(tower, `${dir}/handover.md`), /## 合意\n\n「いいね。入れて」 #[0-9a-f]{8}/);
  assert.ok(!existsSync(tree));
  assert.match(ok(["test", "--all"]), /✓ mail の mail::line: シナリオ 3 件/);
  // Cupola を外しても、普通の quintael check が通る
  const plain = spawnSync(process.execPath, [fileURLToPath(import.meta.resolve("quintael/dist/cli.js")), "check", "--all"], { cwd: tower, encoding: "utf8" });
  assert.equal(plain.status, 0, plain.stdout + plain.stderr);
});

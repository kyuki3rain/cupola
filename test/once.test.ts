/** 小さな変更: 範囲もプロトタイプも挟まず、出来上がりを一度触って終わる。二つのプロジェクトの間で渡すデータも、ここで見る。 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { BINDS, commit, component, DECISIONS, edit, git, HEAD, place, put, read, RULE, SCENARIOS, setUp } from "./kit.ts";

const WEB = `import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { test } from "node:test";
import { placeOrder } from "./order.mjs";
const send = (id, data) => process.env.CUPOLA_SENT && writeFileSync(\`\${process.env.CUPOLA_SENT}/mail/\${id}.json\`, JSON.stringify(data));
test("member free", () => { const o = placeOrder(100, true); send("member_free", o); assert.equal(o.fee, 0); });
test("guest from 5000", () => { const o = placeOrder(5000, false); send("guest_from_5000", o); assert.equal(o.fee, 0); });
`;
const MAIL = `import json
from mail import line

def sent(name):
    return json.load(open(f"handoffs/web/{name}.json"))

def test_member():
    assert line(sent("member_free")) == "無料"

def test_guest():
    assert line(sent("guest_from_5000")) == "無料"
`;

test("小さな変更は「いいね、入れて」の一言で終わり、渡すデータの食い違いで止まる", () => {
  const { tower, web, mail, cupola } = setUp();
  const type = (f: string) => readFileSync(new URL(`../shared/${f}`, import.meta.url), "utf8");
  put(web, {
    "order.mjs": `export const placeOrder = (total, member) => ({ total, member, fee: member || total >= 5000 ? 0 : 500 });\n`,
    "web.test.mjs": WEB,
    ".ael/system.k": HEAD + component("app") + RULE + DECISIONS + place("app", "order", 'impl.symbol("placeOrder", file = "order.mjs")'),
    ".ael/scenarios.k": SCENARIOS(),
    ".ael/tests.k": BINDS({ member_free: ['impl.symbol("member_free", "web.test.mjs", "app::order")'], guest_from_5000: ['impl.symbol("guest_from_5000", "web.test.mjs", "app::order")'] }),
  });
  put(mail, {
    ".gitignore": "__pycache__/\n",
    "mail.py": `def line(order):\n    order["total"]\n    return "無料" if order["fee"] == 0 else f"{order['fee']}円"\n`,
    "test_mail.py": MAIL,
    ".ael/system.k": HEAD + component("mail") + RULE + DECISIONS + place("mail", "line", 'impl.symbol("line", file = "mail.py")'),
    ".ael/scenarios.k": SCENARIOS(),
    ".ael/tests.k": BINDS({ member_free: ['impl.symbol("test_member", "test_mail.py", "mail::line")'], guest_from_5000: ['impl.symbol("test_guest", "test_mail.py", "mail::line")'] }),
  });
  for (const [f, id] of [["member_free", '{"total":100,"member":true,"fee":0}'], ["guest_from_5000", '{"total":5000,"member":false,"fee":0}']]) put(mail, { [`handoffs/web/${f}.json`]: id! });
  for (const d of [web, mail]) {
    spawnSync("ael", ["init"], { cwd: d });
    put(d, { ".ael/ext/decided.k": type("decided.k"), ".ael/ext/scenario.k": type("scenario.k") });
    commit(d);
  }
  edit(tower, ".cupola/config.yaml", "path: ../web,", "path: ../web, sends: [mail],");
  commit(tower);
  const ok = (args: string[], input?: string) => {
    const r = cupola(tower, args, input);
    assert.equal(r.code, 0, `${args.join(" ")}\n${r.out}`);
    return r.out;
  };
  const say = (prompt: string) => ok(["hear", "--hook"], JSON.stringify({ prompt, cwd: tower }));
  assert.match(ok(["test", "--all"]), /✓ mail の mail::line: シナリオ 2 件/);

  // 片方だけ形を変えると、両方のテストが通っていても止まる
  const pay = 'fee: member || total >= 5000 ? 0 : 500';
  edit(web, "order.mjs", pay, 'fee: member || total >= 5000 ? false : 500');
  edit(web, "web.test.mjs", "assert.equal(o.fee, 0)", "assert.ok(!o.fee)");
  const odd = cupola(tower, ["test", "--all"]);
  assert.equal(odd.code, 1);
  assert.match(odd.out, /web が mail へ渡すデータが、mail のテストで使っている写し（handoffs\/web\/）と違います。\w+\.json: fee が 0 から false に（同じ所が違うもの、ほか 1 件）/);
  git(web, "checkout", ".");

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
  edit(app, ".ael/scenarios.k", `scenario.Scenario("guest_from_5000")`, `scenario.Scenario("guest_pays_400") {\n    title = "会員でない人は400円"\n    given = ["会員でない人が100円買う"]\n    then = ["送料は400円"]\n    keeps = [ref.requirement("shipping_fee")]\n    only = [ref.component("app").operation("order")]\n}\nscenario.Scenario("guest_from_5000")`);
  edit(app, ".ael/system.k", "それより下は500円かかる", "それより下は400円かかる");
  todo(/変えた決まり shipping_fee を mail も使っています/);
  ok(["epic", "1", "mail"]);
  const post = join(tree, "mail");
  edit(post, ".ael/system.k", "それより下は500円かかる", "それより下は400円かかる");
  edit(app, ".ael/scenarios.k", `    only = [ref.component("app").operation("order")]\n`, "");
  put(post, { ".ael/scenarios.k": read(app, ".ael/scenarios.k") });
  ok(["weave"]);
  todo(/段 4\/5: 作り直す/);
  edit(app, "order.mjs", "500 }", "400 }");
  put(app, { "web.test.mjs": `${WEB}test("guest pays 400", () => { const o = placeOrder(100, false); assert.equal(o.fee, 400); });\n` });
  edit(app, ".ael/tests.k", 'impl.Bind(ref.constraint("member_free"))', 'impl.Bind(ref.constraint("guest_pays_400")) { verified_by = [impl.symbol("guest_pays_400", "web.test.mjs", "app::order")] }\nimpl.Bind(ref.constraint("member_free"))');
  put(post, { "test_mail.py": `${MAIL}\ndef test_pays():\n    assert line(sent("guest_pays_400")) == "400円"\n` });
  edit(post, ".ael/tests.k", 'impl.Bind(ref.constraint("member_free"))', 'impl.Bind(ref.constraint("guest_pays_400")) { verified_by = [impl.symbol("test_pays", "test_mail.py", "mail::line")] }\nimpl.Bind(ref.constraint("member_free"))');
  edit(post, "mail.py", "def line", "# 送料の一行\ndef line");
  assert.match(cupola(tower, ["test"]).out, /両方にあるシナリオなのに、web のテストが渡したデータを書いていません: guest_pays_400/);
  edit(app, "web.test.mjs", "const o = placeOrder(100, false);", 'const o = placeOrder(100, false); send("guest_pays_400", o);');
  assert.match(ok(["test"]), /・web から mail へ渡すデータを写しました: 新しく渡すもの guest_pays_400\.json[\s\S]*✓ mail の mail::line: シナリオ 3 件/);
  assert.match(read(post, "handoffs/web/guest_pays_400.json"), /"fee":400/);
  // 受ける側が手で作ったデータで確かめていれば、写しを隠しても通るので分かる
  edit(post, "test_mail.py", 'line(sent("guest_pays_400"))', 'line({"total": 100, "fee": 400})');
  assert.match(cupola(tower, ["test"]).out, /handoffs\/web\/ のデータが無くても通ります。.*: guest_pays_400$/m);
  edit(post, "test_mail.py", 'line({"total": 100, "fee": 400})', 'line(sent("guest_pays_400"))');
  // 送ると書くのをやめたら、黙って比べなくなるのではなく、言う
  edit(tower, ".cupola/config.yaml", ", sends: [mail]", "");
  assert.match(cupola(tower, ["test", "--all"]).out, /mail に web から渡されたデータ（handoffs\/web\/）がありますが/);
  git(tower, "checkout", ".cupola/config.yaml");
  ok(["test"]);

  commit(app);
  commit(post);
  commit(tree);
  const pairs = ok(["read"]).match(/^\d+\. \w+::/gm)!;
  ok(["read", "--answer"], pairs.map((_, i) => `${i + 1} 合う`).join("\n"));
  edit(app, "order.mjs", "400 }", "500 }");
  ok(["break", "app::order", "400円を500円に戻す"]);
  edit(app, "order.mjs", "({ total,", "({");
  assert.match(ok(["break", "app::order", "注文から合計を落とす"]), /app::order のテストは通りますが、渡したデータで落ちました: mail の /);
  assert.equal(git(post, "status", "--porcelain"), "");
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
});

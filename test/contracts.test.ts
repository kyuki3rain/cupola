/** プロジェクトの間の約束を、モデルどうしで突き合わせる。 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { BINDS, commit, component, edit, git, HEAD, place, put, RULE, SCENARIOS, setUp } from "./kit.ts";

const CONTRACT = (id = "order_mail") => `ael.Interface("${id}") {
    title = "注文の知らせ"
    statement = "注文を渡すと、確認メールを送る。"
    mechanism = "api"
    preserves = [ref.invariant("order_data")]
}
ael.Invariant("order_data") {
    title = "注文のデータ"
    statement = "注文は、合計 total と送料 fee を、円の整数で必ず持つ。"
    scope = [ref.interface("${id}")]
}
`;
const KEEPS = `    keeps = [ref.requirement("shipping_fee"), ref.invariant("order_data")]\n`;
const own = (c: string, side: string) => component(c).replace(`statement = "全体。"`, `statement = "全体。", ${side} = [ref.interface("order_mail")]`);
const use = (c: string, id: string, code: string) => place(c, id, code).replace("    satisfies", `    preserves = [ref.invariant("order_data")]\n    satisfies`);

function shop() {
  const { tower, web, mail, cupola } = setUp();
  const type = (f: string) => readFileSync(new URL(`../shared/${f}`, import.meta.url), "utf8");
  put(web, {
    "order.mjs": `export const placeOrder = (total, member) => ({ total, fee: member || total >= 5000 ? 0 : 500 });\n`,
    "web.test.mjs": `import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { placeOrder } from "./order.mjs";\ntest("member free", () => assert.deepEqual(placeOrder(100, true), { total: 100, fee: 0 }));\ntest("guest from 5000", () => assert.deepEqual(placeOrder(5000, false), { total: 5000, fee: 0 }));\n`,
    ".ael/system.k": HEAD + own("app", "consumes") + CONTRACT() + RULE + use("app", "order", 'impl.symbol("placeOrder", file = "order.mjs")'),
    ".ael/scenarios.k": SCENARIOS(KEEPS),
    ".ael/tests.k": BINDS({ member_free: ['impl.symbol("member_free", "web.test.mjs", "app::order")'], guest_from_5000: ['impl.symbol("guest_from_5000", "web.test.mjs", "app::order")'] }),
  });
  put(mail, {
    ".gitignore": "__pycache__/\n",
    "mail.py": `def line(order):\n    order["total"]\n    return "無料" if order["fee"] == 0 else f"{order['fee']}円"\n`,
    "test_mail.py": `from mail import line\n\ndef test_member():\n    assert line({"total": 100, "fee": 0}) == "無料"\n\ndef test_guest():\n    assert line({"total": 5000, "fee": 0}) == "無料"\n`,
    ".ael/system.k": HEAD + own("mail", "implements") + CONTRACT() + RULE + use("mail", "line", 'impl.symbol("line", file = "mail.py")'),
    ".ael/scenarios.k": SCENARIOS(KEEPS),
    ".ael/tests.k": BINDS({ member_free: ['impl.symbol("test_member", "test_mail.py", "mail::line")'], guest_from_5000: ['impl.symbol("test_guest", "test_mail.py", "mail::line")'] }),
  });
  for (const d of [web, mail]) {
    spawnSync("ael", ["init"], { cwd: d });
    put(d, { ".ael/ext/decided.k": type("decided.k"), ".ael/ext/scenario.k": type("scenario.k") });
    commit(d);
  }
  return { tower, web, mail, cupola };
}

test("約束の相手が無い、id が違う、文が違う、守る場所が無いのを、テストを流す前のモデルで見つける", () => {
  const { tower, web, mail, cupola } = shop();
  const all = () => cupola(tower, ["test", "--all"]);
  const fine = all();
  assert.equal(fine.code, 0, fine.out);
  assert.doesNotMatch(fine.out, /約束/);
  assert.match(cupola(tower, ["where", "order_data"]).out, /約束 order_mail: 注文を渡すと、確認メールを送る。 api（受け持つ: mail、使う: web）/);

  const odd = (say: RegExp, ...changes: [string, string, string, string?][]) => {
    for (const [d, a, b, f = ".ael/system.k"] of changes) put(d, { [f]: readFileSync(join(d, f), "utf8").replaceAll(a, b) });
    const r = all();
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, say);
    for (const d of [web, mail]) git(d, "checkout", "-q", ".");
    return r.out;
  };
  const drop = `, implements = [ref.interface("order_mail")]`;
  odd(/✗ 約束 order_mail を web が使っていますが、受け持つ所がありません。/, [mail, drop, ""]);
  odd(/✗ 約束 order_mail を web が使っていますが、受け持つ所がありません（使う所の無い約束: mail の mail_order）[\s\S]*・約束 mail_order を mail が受け持っていますが、使う所がありません/, [mail, "order_mail", "mail_order"]);
  odd(/✗ 約束 order_mail の中身（文か、守る決まり）が web と mail で違います/, [mail, "合計 total と", "合計 amount と"]);
  odd(/✗ 約束 order_mail の決まり order_data を使う場所が mail にありません/, [mail, `    preserves = [ref.invariant("order_data")]\n    satisfies`, "    satisfies"]);
  odd(/✗ 約束 order_mail の決まり order_data を確かめるシナリオが mail にありません/, [mail, `, ref.invariant("order_data")`, "", ".ael/scenarios.k"]);
  // 監視塔のプロジェクトを、外の相手として書いても、見逃さない
  const out = (id: string, role = "implements") => `ael.Component("${id}") { title = "相手", statement = "外のサービス。", external = True, ${role} = [ref.interface("order_mail")] }\nael.Interface("order_mail")`;
  odd(/受け持つ所がありません/, [mail, drop, ""], [web, `ael.Interface("order_mail")`, out("mail")]);

  // 外に使う人がいても、受け持つ所の書き忘れは別
  odd(/受け持つ所がありません/, [mail, drop, ""], [mail, `ael.Interface("order_mail")`, out("partner", "consumes")]);

  // 約束をモデルに書けない道具のアプリは、外の相手として書く
  edit(mail, ".ael/system.k", drop, "");
  edit(web, ".ael/system.k", `ael.Interface("order_mail")`, out("mail"));
  edit(tower, ".cupola/config.yaml", "test: python3 run_tests.py", "test: python3 run_tests.py, by: bessemer");
  assert.equal(all().code, 0);
  for (const d of [web, mail, tower]) git(d, "checkout", "-q", ".");

  // 本当に外の相手なら、止めない。使う所の無い約束は、知らせるだけ
  edit(web, ".ael/system.k", `ael.Interface("order_mail")`, out("postman"));
  edit(mail, ".ael/system.k", drop, "");
  const abroad = all();
  assert.equal(abroad.code, 0, abroad.out);
  assert.match(abroad.out, /・約束 order_mail が mail にありますが、受け持つのか使うのかが書いてありません/);
  git(web, "checkout", "-q", ".");
  git(mail, "checkout", "-q", ".");
  edit(web, ".ael/system.k", `, consumes = [ref.interface("order_mail")]`, "");
  const open = all();
  assert.equal(open.code, 0, open.out);
  assert.match(open.out, /・約束 order_mail を mail が受け持っていますが、使う所がありません。外に公開しているなら/);
  edit(mail, ".ael/system.k", `ael.Interface("order_mail")`, out("partner", "consumes"));
  assert.doesNotMatch(all().out, /使う所がありません/);
});

test("エピックは、対象の外のプロジェクトとの約束も見る。プロジェクトが一つなら、何も増えない", () => {
  const { tower, web, mail, cupola } = shop();
  const ok = (args: string[], input?: string) => {
    const r = cupola(tower, args, input);
    assert.equal(r.code, 0, `${args.join(" ")}\n${r.out}`);
    return r.out;
  };
  ok(["case"], "# メールをやめる\n");
  ok(["epic", "1", "stop", "mail"]);
  const tree = join(tower, ".cupola/worktrees/1-stop");
  put(tree, {
    ".cupola/epics/1-stop/epic.md": "# メールをやめる\n\n- ケース: 1\n- 対象: mail\n- モデル: かからない\n\n## すること\n\n- [AI] 文を短くする。 （理由: 長い）\n",
  });
  const post = join(tree, "mail");
  edit(post, ".ael/system.k", `, implements = [ref.interface("order_mail")]`, "");
  assert.match(cupola(tower, ["check"]).out, /段 2\/5: 組み込む\n✗ 決まり、シナリオ、約束のどれかが変わっています/);
  edit(tree, ".cupola/epics/1-stop/epic.md", "かからない", "かかる\n- プロトタイプ: 作らない");
  put(tree, { ".cupola/epics/1-stop/handover.md": "# メールをやめる\n\n## 要件\n\n- [AI] 文を短くする。 （理由: 長い） → なし\n\n## 深掘り\n\n- 空: 変わらない\n" });
  edit(post, ".ael/scenarios.k", "会員が100円買う", "会員が200円買う");
  assert.match(cupola(tower, ["check"]).out, /✗ 約束 order_mail を web が使っていますが、受け持つ所がありません/);

  // 約束を変えていないエピックは、前からの食い違いでは止まらない
  git(post, "checkout", "-q", ".ael/system.k");
  edit(web, ".ael/system.k", "合計 total と", "合計 amount と");
  const other = cupola(tower, ["check"]).out;
  assert.match(other, /・約束 order_mail の中身（文か、守る決まり）が mail と web で違います/);
  assert.doesNotMatch(other, /✗ 約束/);
  git(web, "checkout", "-q", ".");

  // web だけの監視塔
  edit(tower, ".cupola/config.yaml", "  mail: { path: ../mail, test: python3 run_tests.py }\n", "");
  const one = ok(["test", "--all"]);
  assert.doesNotMatch(one, /約束/);
  assert.ok(mail && web);
});

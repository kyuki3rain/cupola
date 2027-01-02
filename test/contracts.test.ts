/** モデルの間の約束を突き合わせる。 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { BINDS, commit, component, edit, git, HEAD, place, put, read, RULE, SCENARIOS, setUp } from "./kit.ts";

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
  assert.match(cupola(tower, ["where", "order_data"]).out, /約束 order_mail: 注文を渡すと、確認メールを送る。 api（受け持つ: mail の mail、使う: web の app）/);

  const odd = (say: RegExp, ...changes: [string, string, string, string?][]) => {
    for (const [d, a, b, f = ".ael/system.k"] of changes) put(d, { [f]: readFileSync(join(d, f), "utf8").replaceAll(a, b) });
    const r = all();
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, say);
    for (const d of [web, mail]) git(d, "checkout", "-q", ".");
    return r.out;
  };
  const drop = `, implements = [ref.interface("order_mail")]`;
  odd(/✗ 約束 order_mail を web の app が使っていますが、受け持つモデルがありません。/, [mail, drop, ""]);
  odd(/✗ 約束 order_mail を web の app が使っていますが、受け持つモデルがありません（使う所の無い約束: mail の mail の mail_order）[\s\S]*・約束 mail_order を mail の mail が受け持っていますが、使う所がありません/, [mail, "order_mail", "mail_order"]);
  odd(/✗ 約束 order_mail の中身（文か、守る決まり）が web と mail で違います/, [mail, "合計 total と", "合計 amount と"]);
  odd(/✗ 約束 order_mail の決まり order_data を使う場所が mail の mail にありません/, [mail, `    preserves = [ref.invariant("order_data")]\n    satisfies`, "    satisfies"]);
  odd(/✗ 約束 order_mail の決まり order_data を確かめるシナリオが mail の mail にありません/, [mail, `, ref.invariant("order_data")`, "", ".ael/scenarios.k"]);
  // 監視塔のプロジェクトを、外の相手として書いても、見逃さない
  const out = (id: string, role = "implements") => `ael.Component("${id}") { title = "相手", statement = "外のサービス。", external = True, ${role} = [ref.interface("order_mail")] }\nael.Interface("order_mail")`;
  odd(/受け持つモデルがありません/, [mail, drop, ""], [web, `ael.Interface("order_mail")`, out("mail")]);

  // 外に使う人がいても、受け持つ所の書き忘れは別
  odd(/受け持つモデルがありません/, [mail, drop, ""], [mail, `ael.Interface("order_mail")`, out("partner", "consumes")]);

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
  assert.match(open.out, /・約束 order_mail を mail の mail が受け持っていますが、使う所がありません。外に公開しているなら/);
  edit(mail, ".ael/system.k", `ael.Interface("order_mail")`, out("partner", "consumes"));
  assert.doesNotMatch(all().out, /使う所がありません/);
});

test("エピックは、対象の外のプロジェクトとの約束も見る。約束を書いていなければ、何も増えない", () => {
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
  assert.match(cupola(tower, ["check"]).out, /✗ 約束 order_mail を web の app が使っていますが、受け持つモデルがありません/);

  // 約束を変えていないエピックは、前からの食い違いでは止まらない
  git(post, "checkout", "-q", ".ael/system.k");
  edit(web, ".ael/system.k", "合計 total と", "合計 amount と");
  const other = cupola(tower, ["check"]).out;
  assert.match(other, /・約束 order_mail の中身（文か、守る決まり）が mail と web で違います/);
  assert.doesNotMatch(other, /✗ 約束/);
  git(web, "checkout", "-q", ".");

  // web だけの監視塔
  edit(tower, ".cupola/config.yaml", "  mail: { path: ../mail, test: python3 run_tests.py }\n", "");
  assert.match(cupola(tower, ["test", "--all"]).out, /✗ 約束 order_mail を web の app が使っていますが、受け持つモデルがありません/);
  edit(web, ".ael/system.k", `, consumes = [ref.interface("order_mail")]`, "");
  edit(web, ".ael/system.k", CONTRACT(), "");
  for (const [f, a] of [[".ael/system.k", `    preserves = [ref.invariant("order_data")]\n`], [".ael/scenarios.k", `, ref.invariant("order_data")`]] as const) put(web, { [f]: readFileSync(join(web, f), "utf8").replaceAll(a, "") });
  assert.doesNotMatch(ok(["test", "--all"]), /約束/);
  assert.ok(mail && web);
});

const pact = (id: string, rule: string, says: string) => `ael.Interface("${id}") { title = "${id}", statement = "${id} の約束。", mechanism = "api", preserves = [ref.invariant("${rule}")] }
ael.Invariant("${rule}") { title = "${rule}", statement = "${says}", scope = [ref.interface("${id}")] }\n`;
/** 一つのリポジトリに、注文、在庫、配送のモデル。送料の決まりは配送が持ち、別のリポジトリのメールは、呼ばずに同じ決まりで計算する。 */
function store() {
  const { tower, web, mail, cupola } = setUp();
  const fee = pact("fee_rule", "fee", "送料は、5,000円以上で無料、それより下は500円。");
  const model = (id: string, more: string) => `ael.Component("${id}") { title = "${id}", statement = "${id} を受け持つ。", ${more} }\n`;
  const at = (c: string, id: string, rules: string[], file: string) => `ael.Operation(ref.component("${c}"), "${id}") { title = "${id}", statement = "${id} をする。", preserves = [${rules.map((r) => `ref.invariant("${r}")`).join(", ")}] }
impl.Bind(ref.component("${c}").operation("${id}")) { code = [impl.file("${file}")] }\n`;
  const scene = (id: string, rule: string, tests: [string, string, string][], more = "") => `scenario.Scenario("${id}") { title = "${id}", given = ["5,000円の注文"], then = ["${id} の通り"], keeps = [ref.invariant("${rule}")]${more} }
impl.Bind(ref.constraint("${id}")) { verified_by = [${tests.map(([name, file, place]) => `impl.symbol("${name}", "${file}", "${place}")`).join(", ")}] }\n`;
  const TOP = "import ael.impl\nimport ael.ref\nimport ext.scenario\n\n";
  const node = (name: string, line: string) => `test("${name}", () => assert.deepEqual(${line}));\n`;
  put(web, {
    "delivery.mjs": `export const feeOf = (total) => (total >= 5000 ? 0 : 500);\nexport const ship = ({ weight }) => ({ no: 1, weight });\n`,
    "stock.mjs": `export const reserve = ({ count }) => ({ left: 10 - count });\n`,
    "page.mjs": `import { feeOf, ship } from "./delivery.mjs";\nimport { reserve } from "./stock.mjs";\nexport const page = (total) => ({ fee: feeOf(total), ...reserve({ count: 1 }), ...ship({ weight: 300 }) });\n`,
    "api.mjs": `export { page as api } from "./page.mjs";\n`,
    "web.test.mjs": `import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { feeOf, ship } from "./delivery.mjs";\nimport { reserve } from "./stock.mjs";\nimport { page } from "./page.mjs";\nimport { api } from "./api.mjs";\n${node("fee free", "feeOf(5000), 0")}${node("ship one", "ship({ weight: 300 }).weight, 300")}${node("reserve one", "reserve({ count: 1 }).left, 9")}${node("page all", "page(5000), { fee: 0, left: 9, no: 1, weight: 300 }")}${node("api all", "api(5000), { fee: 0, left: 9, no: 1, weight: 300 }")}`,
    ".ael/system.k":
      HEAD + component("shop") + model("order", `consumes = [ref.interface("reserve"), ref.interface("ship_request"), ref.interface("fee_rule")]`) + model("stock", `implements = [ref.interface("reserve")]`) + model("delivery", `implements = [ref.interface("ship_request"), ref.interface("fee_rule")]`) +
      pact("reserve", "count", "count は、個数の整数。") + pact("ship_request", "weight", "weight は、グラムの整数。") + fee +
      at("order", "page", ["count", "weight", "fee"], "page.mjs") + at("order", "api", ["count", "weight", "fee"], "api.mjs") + at("stock", "hold", ["count"], "stock.mjs") + at("delivery", "ship", ["weight"], "delivery.mjs") + at("delivery", "fee", ["fee"], "delivery.mjs"),
    ".ael/scenarios.k":
      TOP +
      scene("free", "fee", [["fee_free", "web.test.mjs", "delivery::fee"], ["page_all", "web.test.mjs", "order::page"], ["api_all", "web.test.mjs", "order::api"]]) +
      scene("counted", "count", [["reserve_one", "web.test.mjs", "stock::hold"], ["page_all", "web.test.mjs", "order::page"], ["api_all", "web.test.mjs", "order::api"]]) +
      scene("weighed", "weight", [["ship_one", "web.test.mjs", "delivery::ship"], ["page_all", "web.test.mjs", "order::page"], ["api_all", "web.test.mjs", "order::api"]]),
  });
  put(mail, {
    ".gitignore": "__pycache__/\n",
    "mail.py": `def fee(total):\n    return 0 if total >= 5000 else 500\n`,
    "test_mail.py": `from mail import fee\n\ndef test_free():\n    assert fee(5000) == 0\n`,
    ".ael/system.k": HEAD + component("mail") + model("notice", `consumes = [ref.interface("fee_rule")]`) + fee + at("notice", "mail", ["fee"], "mail.py"),
    ".ael/scenarios.k": TOP + scene("free", "fee", [["test_free", "test_mail.py", "notice::mail"]]),
  });
  for (const d of [web, mail]) {
    spawnSync("ael", ["init"], { cwd: d });
    for (const f of ["decided.k", "scenario.k"]) put(d, { [`.ael/ext/${f}`]: readFileSync(new URL(`../shared/${f}`, import.meta.url), "utf8") });
    commit(d);
  }
  return { tower, web, mail, cupola };
}

test("同じプロジェクトの中のモデルどうしも、呼ばずに同じ決まりに従うモデルも、同じに見る", () => {
  const { tower, web, mail, cupola } = store();
  const all = () => cupola(tower, ["test", "--all"]);
  const fine = all();
  assert.equal(fine.code, 0, fine.out);
  assert.doesNotMatch(fine.out, /約束|確かめていません/);
  const odd = (say: RegExp, d: string, f: string, a: string, b: string, more = "") => {
    edit(d, f, a, b);
    put(d, { [f]: read(d, f) + more });
    const r = all();
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, say);
    git(d, "checkout", "-q", ".");
    return r.out;
  };
  const S = ".ael/system.k";
  odd(/✗ 約束 reserve を web の order が使っていますが、受け持つモデルがありません/, web, S, `implements = [ref.interface("reserve")]`, "");
  odd(/✗ 約束 booking を web の order が使っていますが、受け持つモデルがありません（使う所の無い約束: web の stock の reserve）/, web, S, `consumes = [ref.interface("reserve")`, `consumes = [ref.interface("booking")`, pact("booking", "booked", "count は、個数の整数。"));
  odd(/✗ 約束 ship_request の決まり weight を使う場所が web の delivery にありません/, web, S, `title = "ship", statement = "ship をする。", preserves = [ref.invariant("weight")]`, `title = "ship", statement = "ship をする。"`);
  odd(/✗ 約束 reserve の決まり count を確かめるシナリオが web の stock にありません/, web, ".ael/scenarios.k", `keeps = [ref.invariant("count")]`, `keeps = [ref.invariant("count")], only = [ref.component("order")]`);

  // 呼ばずに、同じ決まりで計算するモデル
  odd(/✗ 約束 fee_rule の中身（文か、守る決まり）が web と mail で違います/, mail, S, "5,000円以上で無料", "3,000円以上で無料");
  odd(/✗ 約束 fee_rule の決まり fee を確かめるシナリオが mail の notice にありません/, mail, ".ael/scenarios.k", `keeps = [ref.invariant("fee")]`, `keeps = []`);
  assert.doesNotMatch(odd(/✗ mail の notice::mail: 「free」のテスト test_mail.py#test_free が落ちました/, mail, "mail.py", "total >= 5000", "total > 5000"), /✗ 約束/);
});

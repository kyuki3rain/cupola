/** モデルの間の約束と、監視塔に submodule で置いたプロジェクト。 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { commit, edit, gap, git, HEAD, inModel, put, read, setUp } from "./kit.ts";

const pact = (id: string, rule: string, says: string) => `ael.Interface("${id}") { title = "${id}", statement = "${id} の約束。", mechanism = "api", preserves = [ref.invariant("${rule}")] }
ael.Invariant("${rule}") { title = "${rule}", statement = "${says}", scope = [ref.interface("${id}")] }\n${gap(`"${rule}"`)}`;
const model = (id: string, more: string) => `${HEAD}ael.Component("${id}") { title = "${id}", statement = "${id} を受け持つ。", ${more} }\n`;
const at = (c: string, id: string, rules: string[], file: string) => `ael.Operation(ref.component("${c}"), "${id}") { title = "${id}", statement = "${id} をする。", preserves = [${rules.map((r) => `ref.invariant("${r}")`).join(", ")}] }
impl.Bind(ref.component("${c}").operation("${id}")) { code = [impl.file("${file}")] }\n`;
const TOP = "import ael.impl\nimport ael.ref\nimport ext.scenario\n\n";
const scene = (id: string, rule: string) => `${TOP}scenario.Scenario("${id}") { title = "${id}", given = ["5,000円の注文"], then = ["${id} の通り"], keeps = [ref.invariant("${rule}")] }\n`;
const binds = (...all: [id: string, name: string, file: string, place: string][]) => `${TOP}${all.map(([id, name, file, place]) => `impl.Bind(ref.constraint("${id}")) { verified_by = [impl.symbol("${name}", "${file}", "${place}")] }\n`).join("")}`;
const node = (name: string, line: string) => `test("${name}", () => assert.deepEqual(${line}));\n`;
const MAIL = "def fee(total):\n    return 0 if total >= 5000 else 500\n";

/** web に注文、在庫、配送のモデル。送料の決まりは場所を持たないモデルにあり、web の注文と mail の知らせが、それぞれ計算する。 */
function store() {
  const all = setUp();
  const { tower, web, mail } = all;
  put(web, {
    "delivery.mjs": `export const ship = ({ weight }) => ({ no: 1, weight });\n`,
    "stock.mjs": `export const reserve = ({ count }) => ({ left: 10 - count });\n`,
    "page.mjs": `import { ship } from "./delivery.mjs";\nimport { reserve } from "./stock.mjs";\nexport const page = (total) => ({ fee: total >= 5000 ? 0 : 500, ...reserve({ count: 1 }), ...ship({ weight: 300 }) });\n`,
    "web.test.mjs": `import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { ship } from "./delivery.mjs";\nimport { reserve } from "./stock.mjs";\nimport { page } from "./page.mjs";\n${node("ship one", "ship({ weight: 300 }).weight, 300")}${node("reserve one", "reserve({ count: 1 }).left, 9")}${node("page all", "page(5000), { fee: 0, left: 9, no: 1, weight: 300 }")}`,
  });
  put(mail, { ".gitignore": "__pycache__/\n", "mail.py": MAIL, "test_mail.py": "from mail import fee\n\ndef test_free():\n    assert fee(5000) == 0\n" });
  put(tower, {
    ...inModel("fee", { "model.k": model("fee", `implements = [ref.interface("fee_rule")]`) + pact("fee_rule", "fee", "送料は、5,000円以上で無料、それより下は500円。"), "scenarios.k": scene("free", "fee") }),
    ...inModel("order", {
      "model.k": model("order", `consumes = [ref.interface("reserve"), ref.interface("ship_request"), ref.interface("fee_rule")]`) + at("order", "page", ["count", "weight", "fee"], "web/page.mjs"),
      "tests.k": binds(...["free", "counted", "weighed"].map((id): [string, string, string, string] => [id, "page_all", "web/web.test.mjs", "order::page"])),
    }),
    ...inModel("stock", { "model.k": model("stock", `implements = [ref.interface("reserve")]`) + pact("reserve", "count", "count は、個数の整数。") + at("stock", "hold", ["count"], "web/stock.mjs"), "scenarios.k": scene("counted", "count"), "tests.k": binds(["counted", "reserve_one", "web/web.test.mjs", "stock::hold"]) }),
    ...inModel("delivery", { "model.k": model("delivery", `implements = [ref.interface("ship_request")]`) + pact("ship_request", "weight", "weight は、グラムの整数。") + at("delivery", "ship", ["weight"], "web/delivery.mjs"), "scenarios.k": scene("weighed", "weight"), "tests.k": binds(["weighed", "ship_one", "web/web.test.mjs", "delivery::ship"]) }),
    ...inModel("notice", { "model.k": model("notice", `consumes = [ref.interface("fee_rule")]`) + at("notice", "mail", ["fee"], "mail/mail.py"), "tests.k": binds(["free", "test_free", "mail/test_mail.py", "notice::mail"]) }),
  });
  for (const d of [web, mail, tower]) commit(d);
  return all;
}

test("相手のいない約束、id の違い、守る場所の無い決まり、片方だけの計算違いを見つけ、外の相手では止めない", () => {
  const { tower, web, mail, cupola } = store();
  const all = () => cupola(tower, ["test", "--all"]);
  const fine = all();
  assert.equal(fine.code, 0, fine.out);
  assert.doesNotMatch(fine.out, /約束|確かめていません/);
  const M = (f: string) => `.ael/${f}.k`;
  const odd = (say: RegExp, f: string, a: string, b: string, more = "") => {
    edit(tower, M(f), a, b);
    put(tower, { [M(f)]: read(tower, M(f)) + more });
    const r = all();
    assert.notEqual(r.code, 0, r.out);
    assert.match(r.out, say);
    git(tower, "checkout", "-q", ".");
  };
  const GIVES = `implements = [ref.interface("reserve")]`;
  odd(/✗ 約束 reserve を order が使っていますが、受け持つモデルがありません/, "stock/model", GIVES, "");
  odd(/component\.order references unresolved target interface\.reserv/, "order/model", `ref.interface("reserve")`, `ref.interface("reserv")`);
  odd(/✗ 約束 booking を order が使っていますが、受け持つモデルがありません（使う所の無い約束: stock の reserve）/, "order/model", `ref.interface("reserve")`, `ref.interface("booking")`, pact("booking", "booked", "x"));
  odd(/✗ 場所 order::page が、約束 reserve の決まりを使っていますが、order の Component に、implements（受け持つ）も consumes（使う）もありません/, "order/model", `ref.interface("reserve"), `, "");
  put(tower, { [M("stock/more")]: `import ael\nimport ael.ref\nael.Invariant("inner") { title = "中", statement = "中だけの決まり。", scope = [ref.component("stock")] }\n` });
  odd(/✗ 場所 order::page が、ほかのモデル（stock）の中の決まり inner を使っています/, "order/model", `ref.invariant("count")`, `ref.invariant("count"), ref.invariant("inner")`);
  git(tower, "clean", "-fdq", ".ael");
  odd(/✗ 約束 ship_request の決まり weight を使う場所が delivery にありません/, "delivery/model", `statement = "ship をする。", preserves = [ref.invariant("weight")]`, `statement = "ship をする。"`);
  odd(/✗ 約束 reserve の決まり count を、stock の場所で確かめるシナリオがありません/, "stock/scenarios", `keeps = [ref.invariant("count")]`, `keeps = [ref.invariant("count")], only = [ref.component("order")]`);
  odd(/duplicate entity id `fee`/, "notice/model", HEAD, HEAD, `ael.Invariant("fee") { title = "送料", statement = "写し。", scope = [ref.component("notice")] }\n`);

  // 本当に外の相手なら、止めない
  const out = (role: string, id: string) => `ael.Component("partner") { title = "外", statement = "外のサービス。", external = True, ${role} = [ref.interface("${id}")] }\n`;
  put(tower, { [M("stock/out")]: `import ael\nimport ael.ref\n${out("implements", "reserve")}` });
  edit(tower, M("stock/model"), GIVES, "");
  assert.doesNotMatch(all().out, /✗ 約束/);
  git(tower, "checkout", "-q", ".");
  git(tower, "clean", "-fdq", ".ael");
  edit(tower, M("order/model"), `ref.interface("ship_request"), `, "");
  edit(tower, M("order/model"), `ref.invariant("weight"), `, "");
  assert.match(all().out, /・約束 ship_request を delivery が受け持っていますが、使う所がありません。外に公開しているなら/);
  put(tower, { [M("delivery/out")]: `import ael\nimport ael.ref\n${out("consumes", "ship_request")}` });
  assert.doesNotMatch(all().out, /使う所がありません/);
  git(tower, "checkout", "-q", ".");
  git(tower, "clean", "-fdq", ".ael");

  // 同じ決まりを、片方だけ違えて計算した
  edit(mail, "mail.py", "total >= 5000", "total > 5000");
  const wrong = all();
  assert.equal(wrong.code, 1);
  assert.match(wrong.out, /✓ web の order::page: シナリオ 3 件[\s\S]*✗ mail の notice::mail: 「free」のテスト test_mail\.py#test_free が落ちました/);
  assert.equal(git(web, "ls-files").includes("cupola"), false, "対象のリポジトリには何も足さない");
});

test("Quint のモデルも、モデルにしない訳も無い決まりを、通さない", () => {
  const { tower, cupola } = store();
  edit(tower, ".ael/stock/model.k", gap('"count"'), "");
  const r = cupola(tower, ["test", "--all"]);
  assert.equal(r.code, 1);
  assert.match(r.out, /✗ 要件とモデルが通りません[\s\S]*count を確かめるモデルがありません/);
});

test("一つのプロジェクトだけを対象にしても、全部の決まりと Quint のモデルを見て、対象でないものを変えたら止める", () => {
  const { tower, cupola } = store();
  put(tower, { ".quintael/models/stock.qnt": "module stock {\n  var left: int\n  action init = left' = 2\n  action take = all { left > 0, left' = left - 1 }\n  action fill = left' = 2\n  action step = any { take, fill }\n  invariant countIsWhole = left >= 0\n}\n" });
  edit(tower, ".ael/stock/model.k", gap('"count"'), `impl.Bind(ref.invariant("count")) { verified_by = [impl.file(".quintael/models/stock.qnt", "countIsWhole"), impl.file(".ael/stock/model.k")] }\n`);
  const ok = (args: string[], input?: string) => {
    const r = cupola(tower, args, input);
    assert.equal(r.code, 0, `${args.join(" ")}\n${r.out}`);
    return r.out;
  };
  ok(["quintael", "pin"]);
  commit(tower);
  ok(["test", "--all"]);
  ok(["case"], "# 見た目\n");
  ok(["epic", "1", "css", "web"]);
  const tree = join(tower, ".cupola/worktrees/1-css");
  put(tree, { ".cupola/epics/1-css/epic.md": "# 見た目\n\n- ケース: 1\n- 対象: web\n- モデル: かからない\n\n## すること\n\n- [AI] 足す。 （理由: 頼まれた）\n" });
  put(join(tree, "web"), { "a.css": "a {}\n" });
  commit(join(tree, "web"));
  commit(tree);
  ok(["test"]);
  ok(["check"]);
  ok(["hear", "いいね、入れて"]);
  put(join(tree, "mail"), { "stray.py": "x = 1\n" });
  assert.match(cupola(tower, ["merge", "いいね、入れて"]).out, /対象にしていない mail を変えています/);
  // 対象に足せば、エピックの枝になる
  git(join(tree, "mail"), "clean", "-fdq");
  ok(["epic", "1", "mail"]);
  commit(tree);
  assert.equal(git(join(tree, "mail"), "branch", "--show-current").trim(), "epic/1-css");
  ok(["test"]);
  ok(["hear", "うん、いいね。入れて"]);
  ok(["check"]);
});

test("モデルが無い時は、テストが通っただけだと知らせる", () => {
  const { tower, cupola } = setUp();
  const r = cupola(tower, ["test", "--all"]);
  assert.match(r.out, /・モデルがありません/);
});

test("submodule のプロジェクトを、並行するエピックで変え、入った版を監視塔が指す", () => {
  const { top, tower, web, cupola, user } = setUp();
  put(web, { "a.test.mjs": `import { test } from "node:test";\ntest("ok", () => {});\n` });
  commit(web);
  edit(tower, ".gitmodules", join(top, "web"), web);
  edit(tower, ".cupola/config.yaml", "  mail: { path: mail, test: python3 run_tests.py }\n", "");
  commit(tower);
  // 取ってきたばかりの監視塔。submodule は空で、中身を取ってきても枝の無い所にいる
  const hub = join(top, "hub");
  git(top, "clone", "-q", tower, hub);
  user(hub);
  assert.match(cupola(hub, ["test", "--all"]).out, /git submodule update --init/);
  git(hub, "submodule", "--quiet", "update", "--init", "web");
  const at = join(hub, "web");
  user(at);
  assert.equal(git(at, "branch", "--show-current"), "");
  const ok = (args: string[], input?: string) => {
    const r = cupola(hub, args, input);
    assert.equal(r.code, 0, `${args.join(" ")}\n${r.out}`);
    return r.out;
  };
  for (const n of ["1", "2"]) {
    ok(["case"], `# ${n}つ目\n`);
    ok(["epic", n, "css"]);
    const tree = join(hub, `.cupola/worktrees/${n}-css`);
    put(tree, { [`.cupola/epics/${n}-css/epic.md`]: `# ${n}つ目\n\n- ケース: ${n}\n- モデル: かからない\n\n## すること\n\n- [AI] 足す。 （理由: 頼まれた）\n` });
    put(join(tree, "web"), { [`${n}.css`]: "a {}\n" });
    commit(join(tree, "web"));
    commit(tree);
    assert.doesNotMatch(git(tree, "show", "--format=", "--name-only"), /^web$/m, "版のずれは、途中のコミットに入らない");
  }
  for (const n of ["1", "2"]) {
    const tree = join(hub, `.cupola/worktrees/${n}-css`);
    if (n === "2") {
      ok(["test", "2"]);
      assert.match(cupola(hub, ["check", "2"]).out, /main が先へ進んでいます[\s\S]*main が先へ進んでいます/);
      for (const d of [tree, join(tree, "web")]) git(d, "merge", "-q", "--no-edit", "main");
    }
    ok(["test", n]);
    ok(["hear", "いいね、入れて"]);
    assert.match(ok(["merge", n, "いいね、入れて"]), /hub\/web → main\nマージしました: .*hub → main/);
    assert.ok(existsSync(join(at, `${n}.css`)));
    assert.match(git(hub, "ls-tree", "HEAD", "web"), new RegExp(git(at, "rev-parse", "main").trim()), "監視塔が、入った版を指す");
    assert.equal(git(hub, "status", "--porcelain"), "");
  }
  assert.ok(!existsSync(join(hub, ".cupola/worktrees/2-css")));
});

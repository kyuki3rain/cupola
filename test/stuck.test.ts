/** テストが終わらない時、止められた時、長い時、つないでいない所が落ちた時。 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { runAll, runTests } from "../src/tests.ts";
import { BINDS, commit, component, DECISIONS, edit, git, HEAD, place, put, read, RULE, SCENARIOS, setUp } from "./kit.ts";

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
// 流れているテストの番号を書かせて、残っていないかを見る。
const PID = join(mkdtempSync(join(tmpdir(), "cupola-pid-")), "pid");
process.env.STUCK_PID = PID;
const alive = () => /^[^Z]/.test(spawnSync("ps", ["-o", "stat=", "-p", read(PID, "")], { encoding: "utf8" }).stdout.trim());
const FEE = `import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
if (process.env.STUCK_PID) writeFileSync(process.env.STUCK_PID, String(process.pid));
import { test } from "node:test";
import { cartFee } from "./cart.mjs";
test("member free", () => assert.equal(cartFee(100, true), 0));
test("guest from 5000", () => assert.equal(cartFee(5000, false), 0));
test("guest pays 400", () => assert.equal(cartFee(100, false), 400));
`;

/** 送料を変えるエピックを、cupola test を通せる所まで進める。 */
function atTest(timeout = "") {
  const { tower, web, cupola } = setUp();
  const type = (f: string) => readFileSync(new URL(`../shared/${f}`, import.meta.url), "utf8");
  put(web, {
    "cart.mjs": "export function cartFee(total, member) {\n  if (member) return 0;\n  return total >= 5000 ? 0 : 500;\n}\n",
    "other.test.mjs": `import { test } from "node:test";\ntest("ほか", () => {});\n`,
    "fee.test.mjs": FEE.replace("400)", "500)").replace(/^test\("guest pays.*\n/m, ""),
    ".ael/system.k": HEAD + component("app") + RULE + DECISIONS + place("app", "cart", 'impl.symbol("cartFee", file = "cart.mjs")'),
    ".ael/scenarios.k": SCENARIOS(),
    ".ael/tests.k": BINDS({ member_free: ['impl.symbol("member_free", "fee.test.mjs", "app::cart")'], guest_from_5000: ['impl.symbol("guest_from_5000", "fee.test.mjs", "app::cart")'] }),
  });
  spawnSync("ael", ["init"], { cwd: web });
  put(web, { ".ael/ext/decided.k": type("decided.k"), ".ael/ext/scenario.k": type("scenario.k") });
  commit(web);
  if (timeout) {
    edit(tower, ".cupola/config.yaml", "path: ../web,", `path: ../web,${timeout}`);
    commit(tower);
  }
  const ok = (args: string[], input?: string) => {
    const r = cupola(tower, args, input);
    assert.equal(r.code, 0, `${args.join(" ")}\n${r.out}`);
    return r.out;
  };
  const no = (args: string[]) => {
    const r = cupola(tower, args);
    assert.notEqual(r.code, 0, r.out);
    return r.out;
  };
  ok(["hear", "--hook"], JSON.stringify({ prompt: "会員でない人の送料、400円にして", cwd: tower }));
  ok(["case"], "# 送料を400円に\n");
  ok(["epic", "1", "fee", "web"]);
  const tree = join(tower, ".cupola/worktrees/1-fee");
  const app = join(tree, "web");
  put(tree, {
    ".cupola/epics/1-fee/epic.md": "# 送料を400円に\n\n- ケース: 1\n- 対象: web\n- モデル: かかる\n- プロトタイプ: 作らない\n\n## すること\n\n- [人] 会員でない人の送料を400円にする。 「会員でない人の送料、400円にして」\n",
    ".cupola/epics/1-fee/handover.md": "# 送料を400円に\n\n## 要件\n\n- [人] 会員でない人の送料を400円にする。 「会員でない人の送料、400円にして」 → fee_400\n\n## 深掘り\n\n- 境目: 5,000円ちょうどは今のまま無料\n",
  });
  edit(app, ".ael/scenarios.k", `scenario.Scenario("guest_from_5000")`, `scenario.Scenario("guest_pays_400") {\n    title = "会員でない人は400円"\n    given = ["会員でない人が100円買う"]\n    then = ["送料は400円"]\n    keeps = [ref.requirement("shipping_fee")]\n}\nscenario.Scenario("guest_from_5000")`);
  edit(app, ".ael/system.k", "それより下は500円かかる", "それより下は400円かかる");
  edit(app, ".ael/tests.k", 'impl.Bind(ref.constraint("member_free"))', 'impl.Bind(ref.constraint("guest_pays_400")) { verified_by = [impl.symbol("guest_pays_400", "fee.test.mjs", "app::cart")] }\nimpl.Bind(ref.constraint("member_free"))');
  ok(["weave"]);
  edit(app, "cart.mjs", ": 500", ": 400");
  put(app, { "fee.test.mjs": FEE });
  const done = () => {
    commit(app);
    if (git(tree, "status", "--porcelain")) commit(tree);
    ok(["test"]);
  };
  return { tower, tree, app, ok, no, done };
}
const loop = (app: string) => edit(app, "cart.mjs", "if (member) return 0;", "if (member) while (true) {}");

test("壊したせいでテストが終わらなければ、上限で止め、どちらにも数えず、元に戻す", () => {
  const { app, ok, no, done } = atTest(" timeout: 4,");
  done();
  loop(app);
  const out = no(["break", "app::cart", "会員で終わらなくする"]);
  assert.match(out, /^web のテストを流しています（上限 4秒）\n✗ 時間切れ: web のテストが 4秒たっても終わらない/);
  assert.match(out, /元に戻しました/);
  assert.equal(git(app, "status", "--porcelain"), "");
  assert.ok(!alive(), "孫のプロセスも残らない");
  assert.doesNotMatch(no(["check"]), /見逃しました/);

  // テストの道具の時間切れで、つないだテストの結果だけが無い
  edit(app, "cart.mjs", "if (member) return 0;", "if (member) process.exit(3);");
  assert.match(no(["break", "app::cart", "会員で落とす"]), /✗ app::cart につないだテストが、最後まで流れませんでした: guest_from_5000、guest_pays_400、member_free（ほかで落ちたテスト: fee\.test\.mjs: .+）/);
  assert.equal(git(app, "status", "--porcelain"), "");

  // cupola test も止まる
  loop(app);
  assert.match(no(["test"]), /✗ web のテストが 4秒たっても終わらないので、止めました[\s\S]*timeout: <秒>/);
  git(app, "checkout", "-q", ".");
  ok(["test"]);
});

test("break の途中で止められても、壊した所が戻るか、次の status で分かる", async () => {
  const { tower, app, ok, no, done } = atTest();
  done();
  const stop = async (signal: NodeJS.Signals) => {
    loop(app);
    const { NODE_TEST_CONTEXT: _, ...env } = process.env;
    const p = spawn(process.execPath, [CLI, "break", "app::cart", "会員で終わらなくする"], { cwd: tower, env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    for (const s of [p.stdout, p.stderr]) s.on("data", (c) => (out += c));
    while (!out.includes("流しています")) await wait(50);
    await wait(700);
    assert.match(ok(["status"]), /「会員で終わらなくする」を壊して確かめています。終わるまで待って/);
    const end = new Promise((done) => p.on("close", done));
    p.kill(signal);
    if (signal === "SIGKILL") {
      await wait(200);
      assert.ok(alive(), "強制的に止めると、テストは残る");
      process.kill(Number(read(PID, "")), "SIGKILL");
    }
    return { code: await end, out };
  };
  for (const s of ["SIGINT", "SIGTERM"] as const) {
    const r = await stop(s);
    assert.equal(r.code, 130, r.out);
    assert.match(r.out, /途中で止められました/);
    assert.ok(!alive());
    assert.equal(git(app, "status", "--porcelain"), "", `${s} でも元に戻す`);
    assert.doesNotMatch(ok(["status"]), /壊した所|壊して確かめて/);
  }
  await stop("SIGKILL");
  const told = ok(["status"]);
  assert.match(told, /「会員で終わらなくする」で壊した所が残っています。戻してください: git -C \S+ restore --source=\w+ --staged --worktree -- cart\.mjs/);
  const undo = () => spawnSync("sh", ["-c", /戻してください: (.*)/.exec(ok(["status"]))![1]!]);
  for (const args of [["test"], ["break", "app::cart", "別の所"], ["break", "--again"]]) assert.match(no(args), /壊した所が残っています/);
  assert.match(no(["check"]), /壊した所が残っています/);
  commit(app);
  assert.match(no(["check"]), /壊した所が残っています/, "そのままコミットしても、気づく");
  undo();
  commit(app);
  assert.doesNotMatch(ok(["status"]), /壊した所/);
  ok(["test"]);

  // 壊した所が残ったまま、隣を直した。黙って忘れず、直しも消さない
  await stop("SIGKILL");
  edit(app, "cart.mjs", "return total", "// 会員でない人\n  return total");
  assert.match(ok(["status"]), /後から別の変更が入っています。.* -- cart\.mjs を見て、壊した所だけを戻してください。戻したら rm (\S+)/);
  assert.match(no(["test"]), /後から別の変更/);
  edit(app, "cart.mjs", "if (member) while (true) {}", "if (member) return 0;");
  spawnSync("sh", ["-c", /戻したら (rm \S+)/.exec(ok(["status"]))![1]!]);
  done();
  assert.match(read(app, "cart.mjs"), /会員でない人/);
});

test("壊し方や git の使い方が違っても、元に戻す。試している間に書いたものは消さない", async () => {
  const { tower, app, ok, no, done } = atTest();
  // 落ちた時だけ、新しいファイルを残すテスト
  edit(app, "fee.test.mjs", `import { test } from`, `process.on("exit", (c) => c && writeFileSync("left.txt", "落ちた"));\nimport { test } from`);
  done();
  const wrong = () => edit(app, "cart.mjs", ": 400", ": 300");
  wrong();
  git(app, "add", ".");
  git(app, "config", "diff.noprefix", "true");
  git(app, "config", "color.diff", "always");
  ok(["break", "app::cart", "送料を間違える"]);
  assert.equal(git(app, "status", "--porcelain").trim(), "?? left.txt");
  rmSync(join(app, "left.txt"));
  edit(app, "fee.test.mjs", "cartFee(100, false), 400", "cartFee(1000, false), 400");
  edit(app, "fee.test.mjs", "cartFee(100, true), 0", "cartFee(200, true), 0");
  done();
  for (const n of [1000, 1001]) {
    assert.match(ok(["break", "--again"]), /✓ app::cart のテストが落ちました[\s\S]*元に戻しました/);
    assert.match(read(app, "cart.mjs"), /: 400/, "二度目も、残ったファイルに邪魔されずに戻す");
    rmSync(join(app, "left.txt"));
    edit(app, "fee.test.mjs", `cartFee(${n},`, `cartFee(${n + 1},`);
    done();
  }

  loop(app);
  const { NODE_TEST_CONTEXT: _, ...env } = process.env;
  const p = spawn("sh", ["-c", `"${process.execPath}" "${CLI}" break app::cart 終わらなくする; echo $? >&2`], { cwd: tower, env, stdio: ["ignore", "pipe", "pipe"] });
  let err = "";
  p.stderr.on("data", (c) => (err += c));
  const end = new Promise((done) => p.on("close", done));
  await new Promise((done) => p.stdout.once("data", done));
  p.stdout.destroy(); // 読む側がいなくなる
  await wait(700);
  edit(app, "cart.mjs", "return total", "// 書きかけ\n  return total");
  spawnSync("pkill", ["-TERM", "-P", String(p.pid)]);
  await end;
  assert.match(err, /後から別の変更が入っています。消さないように、元に戻していません/);
  assert.match(read(app, "cart.mjs"), /書きかけ/);
  assert.match(no(["check"]), /後から別の変更/);
});

test("テストの道具に片付けさせ、残ったサーバーは待たず、終了コードに出ない失敗も落とす", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cupola-run-test-"));
  const run = (test: string, limit = 20_000) => runTests({ dir, project: { name: "x", path: ".", base: "main", test } }, limit);
  const late = await run(`trap 'echo 片付けた > clean; exit 1' TERM; echo '{"Action":"pa' > "$CUPOLA_REPORT"; sleep 30 & wait`, 500);
  assert.ok(late.late && !late.ran, "書きかけの報告は読まない");
  assert.equal(read(dir, "clean"), "片付けた\n");
  const from = Date.now();
  const server = await run(`sleep 30 & echo おわり`);
  assert.ok(!server.late && server.code === 0 && Date.now() - from < 5000);
  const quiet = await run(`echo '{"ImportPath":"m","Action":"build-output","Output":"undefined: x"}' > "$CUPOLA_REPORT"; exit 1`);
  assert.match(quiet.out, /undefined: x/, "画面に何も無ければ、報告を見せる");
  const said: string[] = [];
  const side = { dir, now: { models: [], contracts: [], rules: [], places: [], decisions: [], scenarios: [] }, project: { name: "x", path: ".", base: "main", test: `echo '<testcase name="a"><failure>E   assert 1 == 2</failure></testcase><testcase name="b"><skipped type="todo"/><failure>まだ</failure></testcase>' | tee "$CUPOLA_REPORT"` } };
  assert.equal((await runAll([side], join(dir, "log"), (l) => said.push(l))).ok, false);
  assert.match(said[0]!, /^✗ x のテストが失敗しました（.*）\n    a\n      assert 1 == 2$/);
});

test("長いテストも最後の行まで見る。つないでいないテストが落ちたら、名前と訳を出す", () => {
  const { tower, tree, app, ok, no, done } = atTest();
  const pad = Array.from({ length: 60 }, (_, i) => `  // ${i} ${"-".repeat(100)}\n`).join("");
  put(app, { "fee.test.mjs": FEE.replace(/^test\("([^"]+)", \(\) => (.*)\);$/gm, (_, t, b) => `test("${t}", () => {\n${pad}  ${b};\n});`) });
  done();
  assert.match(ok(["test"]), /✓ web の app::cart: シナリオ 3 件/);
  const pairs = ok(["read"]).match(/^\d+\. \w+::/gm)!;
  ok(["read", "--answer"], pairs.map((_, i) => `${i + 1} 合う`).join("\n"));
  assert.doesNotMatch(no(["check"]), /別の AI が読んでいません/);
  edit(app, "fee.test.mjs", "assert.equal(cartFee(100, false), 400)", "assert.ok(cartFee(100, false))");
  done();
  assert.match(no(["check"]), /別の AI が読んでいません: 1 組/, "41行目より後の変更も、読み直す");

  // 画面に何か出ていても、落ちたテストの名前を出す
  put(app, { "extra.test.mjs": `import { test } from "node:test";\nimport assert from "node:assert/strict";\ntest("つないでいないテスト", () => assert.equal(1, 2, "一と二は違う"));\n` });
  edit(tree, ".cupola/config.yaml", "test: 'node --test", "test: 'echo はじめ; node --test");
  const out = no(["test"]);
  assert.match(out, /✗ web のテストが失敗しました（.*）\n    つないでいないテスト\n      .*一と二は違う/);
  assert.match(out, /✓ web の app::cart/);
  assert.match(read(tower, ".git/cupola/runs/1-fee.log"), /## 落ちたテスト: つないでいないテスト\n/);
});

test("どこで打っても、版が分かる", () => {
  const r = spawnSync(process.execPath, [CLI, "--version"], { cwd: tmpdir(), encoding: "utf8" });
  assert.equal(r.status, 0);
  const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.match(r.stdout, new RegExp(`^cupola ${version.replaceAll(".", "\\.")}( \\([0-9a-f]{7,}(-dirty)?\\))?\n$`));
});

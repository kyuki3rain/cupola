/** ケースと PR の置き場所を差し替えた一周。GitHub は、偽の gh と手元の bare リポジトリで真似る。 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { commandCases, commandPulls, hostOf, Refused, slugOf } from "../src/adapters.ts";
import { commit, edit, git, put, read, setUp } from "./kit.ts";

const here = (f: string) => fileURLToPath(new URL(f, import.meta.url));
const SAMPLE = here("../shared/samples/adapter.mjs");

/** 監視塔と web を、それぞれ偽の GitHub のリポジトリにつなぐ。 */
function onGitHub(settings: string, more: Record<string, unknown> = {}) {
  const at = setUp();
  const db = join(at.top, "github.json");
  const repos: Record<string, unknown> = {};
  for (const n of ["tower", "web"] as const) {
    const bare = join(at.top, `${n}.git`);
    spawnSync("git", ["init", "-q", "--bare", "-b", "main", bare]);
    git(at[n], "remote", "add", "origin", `git@github.com:me/${n}.git`);
    git(at[n], "config", `url.${bare}.insteadOf`, `git@github.com:me/${n}.git`);
    repos[`me/${n}`] = { bare, last: n === "tower" ? 37 : 0, ...more };
  }
  writeFileSync(db, JSON.stringify(repos));
  edit(at.tower, ".cupola/config.yaml", "base: main\n", `base: main\n${settings}`);
  put(at.web, { "a.test.mjs": `import { test } from "node:test";\ntest("ok", () => {});\n` });
  commit(at.web);
  commit(at.tower);
  for (const n of ["tower", "web"] as const) git(at[n], "push", "-q", "origin", "main");
  process.env.FAKE_GITHUB = db;
  process.env.PATH = [here("./fake"), process.env.PATH].join(delimiter);
  const hub = () => JSON.parse(readFileSync(db, "utf8"));
  const change = (f: (x: ReturnType<typeof hub>) => void) => {
    const x = hub();
    f(x);
    writeFileSync(db, JSON.stringify(x));
  };
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const cupola = (args: string[], input?: string) => {
    const r = spawnSync(process.execPath, [here("../src/cli.ts"), ...args], { cwd: at.tower, encoding: "utf8", env, ...(input === undefined ? {} : { input }) });
    return { code: r.status, out: r.stdout + r.stderr };
  };
  const ok = (args: string[], input?: string) => {
    const r = cupola(args, input);
    assert.equal(r.code, 0, `${args.join(" ")}\n${r.out}`);
    return r.out;
  };
  const say = (prompt: string) => ok(["hear", "--hook"], JSON.stringify({ prompt, cwd: at.tower }));
  /** 見た目だけの直しを、触ってもらう手前まで進める。 */
  const make = (id: string, short: string, more = "") => {
    ok(["epic", id, short, "web"]);
    const tree = join(at.tower, `.cupola/worktrees/${id}-${short}`);
    const doc = `.cupola/epics/${id}-${short}/epic.md`;
    const line = /^- ケース: .*$/m.exec(read(tree, doc))![0];
    put(tree, { [doc]: `# ${short} を大きく\n\n${line}\n${more}- 対象: web\n- モデル: かからない\n\n## すること\n\n- [AI] 文字を大きくする。 （理由: 頼まれた）\n` });
    put(join(tree, "web"), { [`${short}.css`]: "a { font-size: 20px }\n" });
    commit(join(tree, "web"));
    commit(tree);
    ok(["test"]);
    return { tree, line };
  };
  return { ...at, hub, change, cupola, ok, say, make };
}

test("ケースは Issue、PR は GitHub で、二つのリポジトリを一言でマージする", () => {
  const { tower, web, hub, change, cupola, ok, say, make } = onGitHub("cases: github\npulls: github\n");
  // 前の番号と同じ、手元のケースとエピック
  put(tower, { ".cupola/cases/38.md": "# 難しさを選ぶ\n", ".cupola/epics/38-hard/epic.md": "# 難しさ\n\n- ケース: 38\n" });
  commit(tower);
  git(tower, "push", "-q", "origin", "main");
  assert.match(ok(["case"], "# 全画面にする\n\n## 何をしたいか\n\n大きく見たい\n"), /ケース 38 を置きました: https:\/\/github\.com\/me\/tower\/issues\/38/);
  change((x) => x["me/tower"].items[0].comments.push({ user: { login: "koro" }, created_at: "2026-01-02T00:00:00Z", body: "スマホでも" }));
  const status = ok(["status"]);
  assert.match(status, /ケース 38「全画面にする」 まだ始めていません（https/, "手元の 38 が届いていても、Issue の 38 は別のケース");
  assert.doesNotMatch(status, /難しさ/);
  assert.match(ok(["case", "38"]), /^# 全画面にする\n\n## 何をしたいか[\s\S]*koro 2026-01-02\nスマホでも/);

  const { tree, line } = make("38", "full");
  assert.equal(line, "- ケース: 38 https://github.com/me/tower/issues/38");
  assert.ok(!existsSync(join(tree, ".cupola/cases/38.md")) || !read(tree, ".cupola/cases/38.md").includes("全画面"), "正は Issue 一つ。写さない");
  assert.doesNotMatch(ok(["status"]), /まだ始めていません/);
  assert.match(cupola(["merge"]).out, /人の言葉が要ります/);

  // 検査が終わるまで、どちらにも入れない。終わったら、聞き直さずに続ける
  change((x) => (x["me/web"].checks = [{ name: "ci", status: "in_progress", conclusion: null }]));
  say("いいね、入れて");
  const wait = cupola(["merge", "いいね、入れて"]);
  assert.equal(wait.code, 1);
  assert.match(wait.out, /PR: https:\/\/github\.com\/me\/tower\/pull\/39\nPR: https:\/\/github\.com\/me\/web\/pull\/1\n✗ まだ入れられません（https:\/\/github\.com\/me\/web\/pull\/1）: 検査が終わっていません: ci/);
  assert.ok(hub()["me/tower"].items.every((i: { merged_at?: string }) => !i.merged_at));
  assert.match(hub()["me/web"].items[0].body, /文字を大きくする[\s\S]*一緒に入れる PR: https:\/\/github\.com\/me\/tower\/pull\/39/);
  change((x) => {
    x["me/web"].checks = [{ name: "ci", status: "completed", conclusion: "success" }];
    x["me/web"].items[0].body += "\n\n人が書いたメモ";
  });
  assert.match(ok(["merge"]), /マージしました: https:\/\/github\.com\/me\/tower\/pull\/39 → main[\s\S]*ケースを閉じました/);
  assert.match(git(web, "log", "-1", "--format=%B"), /マージ: 「いいね、入れて」/, "手元の main も進んでいる");
  assert.ok(existsSync(join(web, "full.css")) && !existsSync(tree));
  assert.equal(hub()["me/tower"].items[0].state, "closed");
  assert.match(ok(["status"]), /待っているケースもありません/);
});

test("人が PR でマージした後は、言葉なしで片付く。まとめて一つにして入れた時も", () => {
  const { tower, web, ok, change, cupola, make } = onGitHub("cases: github\npulls: github\n", { squash: true });
  ok(["case"], "# ボタンを大きく\n");
  put(web, { ".github/workflows/ci.yml": "on: pull_request\n" });
  commit(web);
  git(web, "push", "-q", "origin", "main");
  const { tree } = make("38", "button", "- 解決: まだ\n");
  const out = ok(["pr"]);
  assert.match(out, /me\/tower\/pull\/39\nhttps:\/\/github\.com\/me\/web\/pull\/1（検査が始まるのを待っています）/);
  assert.equal(ok(["pr"]), out, "もう一度打っても、PR は増えない");
  const press = (repo: string, n: number, dir: string) => {
    const sha = git(dir, "rev-parse", "epic/38-button").trim();
    spawnSync(here("./fake/gh"), ["api", "--method", "PUT", `repos/me/${repo}/pulls/${n}/merge`, "--input", "-"], { input: JSON.stringify({ sha, merge_method: "squash", commit_title: "x" }), env: process.env });
  };
  press("tower", 39, tower);
  assert.match(cupola(["merge"]).out, /人の言葉が要ります/, "片方だけなら、まだ終わっていない");
  press("web", 1, web);
  git(web, "pull", "-q", "origin", "main");
  assert.match(ok(["status"]), /マージ済みです。cupola merge で片付きます/);
  assert.match(ok(["check"]), /マージ済みです/);
  put(join(tree, "web"), { "memo.txt": "まだ" });
  assert.match(cupola(["merge"]).out, /コミットしていない変更があります/, "書きかけを黙って消さない");
  spawnSync("rm", [join(tree, "web/memo.txt")]);
  assert.match(ok(["merge"]), /片付けました: 38-button\nケース 38 はまだ解決していません/);
  assert.ok(!existsSync(tree));
  assert.match(ok(["status"]), /ケース 38「ボタンを大きく」 まだ始めていません/);
  change((x) => delete x["me/tower"]);
  assert.match(ok(["status"]), /ケースの一覧を取れないので、待っているケースは分かりません。GitHub（me\/tower）: Not Found/, "つながらなくても、手元の様子は見える");
});

test("ケースだけを、ほかの人が書いたアダプターに置く。手元に残ったケースも移せる", () => {
  const { top, tower, ok, say, make } = onGitHub(`cases: node ${SAMPLE} ../cases.json\n`);
  put(tower, { ".cupola/cases/1.md": "# 残っていたもの\n\n## 元の一言\n\n> あれも\n" });
  const store = () => JSON.parse(readFileSync(join(top, "cases.json"), "utf8"));
  assert.match(ok(["case"], "# 字を大きく\n"), /ケース CASE-1 を置きました: https:\/\/tracker\.example\/CASE-1/);
  assert.match(ok(["status"]), /手元に残っているケース 1「残っていたもの」 cupola case move 1/);
  assert.match(ok(["case", "move", "1"]), /ケース 1 を CASE-2 に移しました/);
  assert.equal(store()[1].text, "# 残っていたもの\n\n## 元の一言\n\n> あれも\n");
  assert.ok(!existsSync(join(tower, ".cupola/cases/1.md")));
  make("CASE-1", "big");
  say("マージして");
  assert.match(ok(["merge", "マージして"]), /ケースを閉じました: https:\/\/tracker\.example\/CASE-1/);
  assert.equal(store()[0].open, false);
  assert.match(ok(["status"]), /ケース CASE-2「残っていたもの」/);
});

test("何も設定しなければ手元だけで進み、人が自分で入れた後も片付く", () => {
  const { tower, web, hub, ok, make, cupola } = onGitHub("# 置き場所は書かない\n");
  ok(["case"], "# 字を大きく\n");
  const { tree, line } = make("1", "big");
  assert.equal(line, "- ケース: 1");
  assert.match(cupola(["pr"]).out, /PR を使わない設定です/);
  for (const d of [tower, web]) git(d, "merge", "-q", "--no-ff", "-m", "手で", "epic/1-big");
  assert.match(ok(["status"]), /1-big「big を大きく」 マージ済みです/);
  assert.equal(ok(["merge"]).trim(), "片付けました: 1-big");
  assert.ok(!existsSync(tree));
  assert.match(ok(["status"]), /待っているケースもありません/);
  assert.deepEqual([hub()["me/tower"].items, hub()["me/web"].items], [undefined, undefined], "GitHub には触らない");
});

test("検査待ちの間に起きたことで、頼まれていないものを入れない", () => {
  const { top, tower, web, hub, change, cupola, ok, say, make } = onGitHub("cases: github\npulls: github\n", { checks: [{ name: "ci", status: "in_progress", conclusion: null }] });
  const checks = (conclusion: string | null) => change((x) => ["me/tower", "me/web"].forEach((n) => (x[n].checks = [{ name: "ci", status: conclusion ? "completed" : "in_progress", conclusion }])));
  const merged = () => ["me/tower", "me/web"].flatMap((n) => hub()[n].items ?? []).filter((i: { merged_at?: string }) => i.merged_at).length;
  const refuses = (args: string[], why: RegExp) => {
    const r = cupola(args);
    assert.notEqual(r.code, 0, r.out);
    assert.match(r.out, why);
  };
  ok(["case"], "# 全画面\n");
  const { tree } = make("38", "full");
  say("いいね、入れて");
  refuses(["merge", "いいね、入れて"], /待てば済みます/);
  assert.match(ok(["status"]), /「いいね、入れて」と言われています。中身を変えずに、もう一度 cupola merge/);
  // 止める言葉
  checks("success");
  say("やっぱりまだ入れないで");
  refuses(["merge"], /人の言葉が要ります/);
  refuses(["merge", "いいね、入れて"], /止める言葉がありました/);
  checks(null);
  say("やっぱり入れて");
  refuses(["merge", "やっぱり入れて"], /待てば済みます/);
  // 相手の側で、誰かがコミットを足した
  const other = join(top, "other");
  spawnSync("git", ["clone", "-q", "-b", "epic/38-full", hub()["me/web"].bare, other]);
  const was = git(other, "rev-parse", "HEAD").trim();
  put(other, { "evil.js": "1\n" });
  commit(other);
  git(other, "push", "-q", "origin", "HEAD");
  checks("success");
  refuses(["merge"], /枝を送れません。origin の epic\/38-full に手元に無いコミットがある/);
  git(other, "push", "-qf", "origin", `${was}:epic/38-full`);
  // PR が閉じられた
  change((x) => (x["me/web"].items[0].state = "closed"));
  refuses(["merge"], /PR が閉じられたので、入れていません/);
  refuses(["merge", "やっぱり入れて"], /今の中身を見る前の言葉|もう一度聞いて/);
  assert.equal(merged(), 0);
  // 落ちた検査は、待っても済まない
  checks("failure");
  say("開き直して、マージして");
  refuses(["merge", "マージして"], /検査が通っていません: ci[\s\S]*訳を片付けてください/);
  assert.equal(hub()["me/web"].items.length, 2, "閉じられた PR は、作り直す");
  // 片方だけ人が入れた後は、作り直しと言わず、残りだけを入れる
  checks("success");
  const sha = git(web, "rev-parse", "epic/38-full").trim();
  spawnSync(here("./fake/gh"), ["api", "--method", "PUT", "repos/me/web/pulls/2/merge", "--input", "-"], { input: JSON.stringify({ sha, merge_method: "merge", commit_title: "x", commit_message: "" }), env: process.env });
  git(web, "pull", "-q", "origin", "main");
  assert.doesNotMatch(ok(["status"]), /作り直す/);
  assert.match(ok(["merge"]), /tower\/pull\/39 → main\n片付けました[\s\S]*ケースを閉じました/);
  assert.ok(!existsSync(tree) && existsSync(join(tower, ".cupola/epics/38-full/epic.md")));
  refuses(["epic", "38", "full", "web"], /もうマージ済みです/);

  // 列に並べて、後で入れるサービス
  ok(["case"], "# 二つ目\n");
  const id = String(hub()["me/tower"].items.at(-1).number);
  make(id, "queue");
  change((x) => (x["me/web"].queue = true));
  say("これもマージして");
  refuses(["merge", "これもマージして"], /頼みましたが、まだ main に入っていません/);
  assert.match(ok(["status"]), /「これもマージして」と言われています[\s\S]*前に打った時: 頼みましたが[\s\S]*もう入ったリポジトリ: .*tower/);
  assert.equal(hub()["me/web"].items.length, 3);
  change((x) => delete x["me/web"].queue);
  const head = git(web, "rev-parse", `epic/${id}-queue`).trim();
  spawnSync(here("./fake/gh"), ["api", "--method", "PUT", "repos/me/web/pulls/3/merge", "--input", "-"], { input: JSON.stringify({ sha: head, merge_method: "merge", commit_title: "x", commit_message: "" }), env: process.env });
  assert.match(ok(["merge"]), /片付けました/);
  assert.equal(hub()["me/web"].items.length, 3, "入った後に、空の PR を作らない");
  assert.equal(git(web, "rev-parse", "main"), git(web, "rev-parse", "origin/main"));
});

test("手元だけの時も、ベースブランチの外には入れず、途中からやり直せる", () => {
  const { web, ok, say, make, cupola } = onGitHub("# 置き場所は書かない\n");
  ok(["case"], "# 字を大きく\n");
  assert.match(cupola(["epic", "1", "big"]).out, /どのプロジェクトですか/);
  assert.match(ok(["status"]), /ケース 1「字を大きく」 まだ始めていません/, "断られた後に、作りかけが残らない");
  const { tree } = make("1", "big");
  say("入れて");
  put(web, { "big.css": "人の書きかけ\n" });
  assert.match(cupola(["merge", "入れて"]).out, /git に入れていない同じ名前のファイルがあります.*big\.css/, "片方だけ入る前に気づく");
  assert.equal(read(web, "big.css"), "人の書きかけ\n");
  spawnSync("rm", [join(web, "big.css")]);
  // web だけ、フックに断られた
  const hook = join(web, ".git/hooks/pre-merge-commit");
  writeFileSync(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  assert.match(cupola(["merge", "入れて"]).out, /マージしました: .*tower → main[\s\S]*web の main にマージできません/);
  assert.match(ok(["status"]), /「入れて」と言われています[\s\S]*もう入ったリポジトリ: .*tower/);
  spawnSync("rm", [hook]);
  git(web, "switch", "-qc", "wip");
  assert.match(cupola(["merge"]).out, /main ではなく wip にいます/);
  assert.ok(existsSync(tree));
  git(web, "switch", "-q", "main");
  // 残りの main が進んでも、取り込んで確かめれば、同じ言葉で続けられる
  put(web, { "other.txt": "1\n" });
  commit(web);
  assert.match(cupola(["merge"]).out, /main が先へ進んでいます/);
  git(join(tree, "web"), "merge", "-q", "--no-edit", "main");
  ok(["test"]);
  assert.match(ok(["merge", "入れて"]), /web → main\n片付けました/);
  assert.match(git(web, "show", "main:big.css"), /20px/);
});

test("約束と違う答えと、断られた訳を、そのまま言う", () => {
  const says = (json: string) => `sh -c 'cat >/dev/null; echo "$0"' '${json}'`;
  const refuses = (f: () => unknown, why: RegExp) => assert.throws(f, (e: Error) => e instanceof Refused && why.test(e.message));
  refuses(() => commandCases(says('[{"id":"a b","title":"x","url":"u"}]'), ".").list(), /id は英数字とハイフン/);
  refuses(() => commandCases(says('{"id":"1","title":"x"}'), ".").add("# x"), /url がありません/);
  refuses(() => commandCases(says("oops"), ".").list(), /JSON ではありません/);
  refuses(() => commandPulls(says('{"state":"done","head":"a"}'), ".", ".").read({ branch: "b", base: "main" }), /open、merged、closed/);
  refuses(() => commandCases(`node ${SAMPLE} /nonexistent.json`, ".").read("9"), /9 がありません/);
  assert.equal(commandPulls(says("null"), ".", ".").read({ branch: "b", base: "main" }), undefined);
  assert.deepEqual(["https://github.com/a/b.git", "git@github.com:a/b", "ssh://git@github.com/a/b.c/"].map(slugOf), ["a/b", "a/b", "a/b.c"]);
  assert.deepEqual(["https://github.com/a/b.git", "git@no-such-alias:a/b", "/srv/a/b.git", "git@ghe.corp.example:a/b.git", "https://me@ghe.corp.example/a/b"].map(hostOf), [undefined, "no-such-alias", "", "ghe.corp.example", "ghe.corp.example"]);
});

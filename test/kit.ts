/** 小さな監視塔と、そこに submodule で置いた二つのプロジェクト（web と mail）を作る。 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// 手元のフォルダから submodule を足せるように。
Object.assign(process.env, { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "protocol.file.allow", GIT_CONFIG_VALUE_0: "always" });
// 監視塔を作るたびに AEL を取ってこないように、PATH にあるものを使う。
process.env.QUINTAEL_AEL ??= process.env.PATH!.split(delimiter).map((p) => join(p, "ael")).find((f) => existsSync(f)) ?? "";

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
export const put = (dir: string, files: Record<string, string>) => {
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, f)), { recursive: true });
    writeFileSync(join(dir, f), text);
  }
};
export const read = (dir: string, f: string) => readFileSync(join(dir, f), "utf8");
export const edit = (dir: string, f: string, from: string, to: string) => {
  const text = read(dir, f);
  if (!text.includes(from)) throw new Error(`${f} に ${from} がない`);
  writeFileSync(join(dir, f), text.replace(from, to));
};
export const git = (dir: string, ...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
export const commit = (dir: string, message = "wip") => {
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", message);
};

/** cupola を打つ。 */
export const run = (dir: string, args: string[], input?: string) => {
  // 中で node --test を流すので、外の node --test の印を外す。
  const { NODE_TEST_CONTEXT: _, ...env } = process.env;
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd: dir, encoding: "utf8", env, ...(input === undefined ? {} : { input }) });
  return { code: r.status, out: r.stdout + r.stderr };
};

/** pytest の代わりに、test_ で始まる関数を流して JUnit XML を書く。 */
const PYTEST = `import os, test_mail
cases, bad = "", 0
for name in [n for n in dir(test_mail) if n.startswith("test_")]:
    try:
        getattr(test_mail, name)()
        cases += f'<testcase classname="test_mail" name="{name}"/>'
    except Exception as e:
        bad += 1
        cases += f'<testcase classname="test_mail" name="{name}"><failure message="failed"/></testcase>'
open(os.environ["CUPOLA_REPORT"], "w").write(f"<testsuites><testsuite name='m'>{cases}</testsuite></testsuites>")
raise SystemExit(1 if bad else 0)
`;

export function setUp() {
  const top = mkdtempSync(join(tmpdir(), "cupola-test-"));
  const at = (n: string) => join(top, n);
  const user = (dir: string) => (git(dir, "config", "user.name", "t"), git(dir, "config", "user.email", "t@example.com"));
  for (const n of ["tower", "web", "mail"]) {
    mkdirSync(at(n));
    git(at(n), "init", "-q", "-b", "main");
    user(at(n));
  }
  put(at("web"), {
    "cart.mjs": `export function cartFee(total) {\n  return total >= 5000 ? 0 : 500;\n}\n`,
    "confirm.mjs": `export function confirmFee(total) {\n  if (total > 5000) return 0;\n  return 500;\n}\n`,
  });
  put(at("mail"), {
    "run_tests.py": PYTEST,
    "test_mail.py": "from mail import shipping_line\n\n\ndef test_guest():\n    assert shipping_line(5000, False) == 0\n",
    "mail.py": `\n\n\ndef shipping_line(total, member):\n    return 0 if total >= 5000 else 500\n`,
  });
  commit(at("web"));
  commit(at("mail"));
  put(at("tower"), {
    ".cupola/config.yaml": `base: main
projects:
  web: { path: web, test: 'node --test --test-reporter=junit --test-reporter-destination="$CUPOLA_REPORT"' }
  mail: { path: mail, test: python3 run_tests.py }
`,
  });
  for (const n of ["web", "mail"]) {
    git(at("tower"), "submodule", "--quiet", "add", at(n), n);
    user(join(at("tower"), n));
    git(join(at("tower"), n), "remote", "remove", "origin");
  }
  const made = run(at("tower"), ["init"]);
  if (made.code !== 0) throw new Error(made.out);
  commit(at("tower"));
  return { top, tower: at("tower"), web: join(at("tower"), "web"), mail: join(at("tower"), "mail"), cupola: run, user };
}

export const HANDOVER = `# 会員の送料を無料にする

## 要件

- [人] 会員が、買い物の途中で、送料がかからないと分かる。 「会員なら送料タダにしたい」 → member_sees_free

## 決めたこと

- [人] 会員は、いくら買っても無料にする。 「金額は関係なし」 （理由: 「会員の得を分かりやすくしたい」） → member_any
- [AI] 5,000円ちょうどは無料に含める。 （理由: カートが今そうなっている） → line_included
`;
const scene = (id: string, title: string, given: string, more: string) =>
  `scenario.Scenario("${id}") {\n    title = "${title}"\n    given = ["${given}"]\n    then = ["送料は0円"]\n${more}}\n`;
/** `more` は keeps など。 */
export const SCENARIOS = (more = `    keeps = [ref.requirement("shipping_fee")]\n`) =>
  `import ael.ref\nimport ext.scenario\n\n${scene("member_free", "会員は無料", "会員が100円買う", more)}${scene("guest_from_5000", "会員でない人は5,000円から無料", "会員でない人が5,000円買う", more)}`;
/** シナリオと、場所ごとのテスト。 */
export const BINDS = (binds: Record<string, string[]>) =>
  `import ael.impl\nimport ael.ref\n\n${Object.entries(binds).map(([id, tests]) => `impl.Bind(ref.constraint("${id}")) { verified_by = [${tests.join(", ")}] }`).join("\n")}\n`;

/** 状態の関わらない決まりに書く、Quint のモデルにしない訳。 */
export const gap = (id: string) => `impl.Bind(ref.invariant(${id})) { unverified = [impl.Gap { reason = "計算だけで決まる" }] }\n`;
export const RULE = `ael.Requirement("shipping_fee") {
    title = "送料"
    statement = "会員は送料が無料。会員でない人は、5,000円以上で無料、それより下は500円かかる。"
}
`;
export const DECISIONS = `decided.Decided("member_any") {
    title = "会員は金額を問わない"
    statement = "会員は、いくら買っても送料を無料にする。"
    rationale = "理由は聞いていない。"
    by = "人"
    words = "金額は関係なし"
    governs = [ref.requirement("shipping_fee")]
}
decided.Decided("line_included") {
    title = "境目"
    statement = "5,000円ちょうどは無料に含める。"
    rationale = "カートが今そうなっている。"
    by = "AI"
    governs = [ref.requirement("shipping_fee")]
}
`;
export const place = (c: string, id: string, code: string) => `ael.Operation(ref.component("${c}"), "${id}") {
    title = "${id}"
    statement = "送料を出す。"
    satisfies = [ref.requirement("shipping_fee")]
}
impl.Bind(ref.component("${c}").operation("${id}")) { code = [${code}] }
`;
export const HEAD = "import ael\nimport ael.impl\nimport ael.ref\nimport ext.decided\n\n";
export const component = (c: string) =>
  `ael.Component("${c}") { title = "${c}", statement = "${c} を受け持つ。" }\n`;
/** 監視塔の中の、モデルの置き場所。 */
export const inModel = (model: string, files: Record<string, string>) => Object.fromEntries(Object.entries(files).map(([f, text]) => [`.ael/${model}/${f}`, text]));
/** 二つのモデルが、呼ばずに同じ送料の決まりに従う形。決まりは、場所を持たない送料のモデルが持つ。 */
export const SHARED = `ael.Component("fee") { title = "送料", statement = "送料の決まりを持つ。", implements = [ref.interface("fee_rule")] }
ael.Interface("fee_rule") { title = "送料の決まり", statement = "送料を、同じ決まりで計算する。", mechanism = "api", preserves = [ref.invariant("shipping_fee")] }
`;
export const sharing = (text: string) =>
  text.replaceAll("ref.requirement(", "ref.invariant(").replace(/ael\.Requirement\((.*)\) \{/, `ael.Invariant($1) {\n    scope = [ref.interface("fee_rule")]`).replace(/ael\.Invariant\((.*?)\)[^}]*\}\n/, (all, id) => all + gap(id))
    .replaceAll("satisfies = ", "preserves = ").replaceAll(/(ael\.Component\("(?:app|mail)"\) \{)/g, `$1 consumes = [ref.interface("fee_rule")],`);

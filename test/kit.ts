/** 小さな監視塔と、二つの別リポジトリ（web と mail）を作る。 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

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

/** `前提 会員|会員でない人 が N円 買う` の形だけを知っている、とても小さなシナリオの流し役。 */
const RUNNER = `import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
const [, , ...cmd] = process.argv;
const elements = readdirSync(process.env.CUPOLA_FEATURES).flatMap((f) =>
  readFileSync(process.env.CUPOLA_FEATURES + "/" + f, "utf8").split(/シナリオ: /).slice(1).map((b) => {
    const [name, ...rest] = b.split("\\n");
    const m = /前提 (会員|会員でない人)が([\\d,]+)円買う[\\s\\S]*ならば 送料は([\\d,]+)円/.exec(rest.join("\\n"));
    const n = (s) => s.replace(/,/g, "");
    const got = spawnSync(cmd[0], [...cmd.slice(1), process.env.CUPOLA_PLACE, n(m[2]), m[1] === "会員" ? "1" : "0"], { encoding: "utf8" }).stdout.trim();
    return { type: "scenario", name: name.trim(), steps: [{ result: { status: "passed" } }, { result: { status: got === n(m[3]) ? "passed" : "failed", error_message: "送料が " + got } }] };
  }));
writeFileSync(process.env.CUPOLA_REPORT, JSON.stringify([{ elements }]));
`;

export function setUp() {
  const top = mkdtempSync(join(tmpdir(), "cupola-test-"));
  const at = (n: string) => join(top, n);
  for (const n of ["tower", "web", "mail"]) {
    mkdirSync(at(n));
    git(at(n), "init", "-q", "-b", "main");
    git(at(n), "config", "user.name", "t");
    git(at(n), "config", "user.email", "t@example.com");
  }
  put(at("web"), {
    "run.mjs": RUNNER,
    "cart.mjs": `export function cartFee(total) {\n  return total >= 5000 ? 0 : 500;\n}\n`,
    "confirm.mjs": `export function confirmFee(total) {\n  if (total > 5000) return 0;\n  return 500;\n}\n`,
    "place.mjs": `import { cartFee } from "./cart.mjs";\nimport { confirmFee } from "./confirm.mjs";\nconst [, , place, total, member] = process.argv;\nconst fee = { "app::cart": cartFee, "app::confirm": confirmFee }[place];\nconsole.log(fee(Number(total), member === "1"));\n`,
  });
  put(at("mail"), {
    "run.mjs": RUNNER,
    "mail.py": `import sys\n\n\ndef shipping_line(total, member):\n    return 0 if total >= 5000 else 500\n\n\nif __name__ == "__main__":\n    print(shipping_line(int(sys.argv[2]), sys.argv[3] == "1"))\n`,
  });
  commit(at("web"));
  commit(at("mail"));
  const cupola = (dir: string, args: string[], input?: string) => {
    const r = spawnSync(process.execPath, [CLI, ...args], { cwd: dir, encoding: "utf8", ...(input === undefined ? {} : { input }) });
    return { code: r.status, out: r.stdout + r.stderr };
  };
  put(at("tower"), {
    ".cupola/config.yaml": `base: main
projects:
  web: { path: ../web, scenarios: node run.mjs node place.mjs }
  mail: { path: ../mail, scenarios: node run.mjs python3 mail.py }
`,
  });
  cupola(at("tower"), ["init"]);
  commit(at("tower"));
  return { top, tower: at("tower"), web: at("web"), mail: at("mail"), cupola };
}

export const HANDOVER = `# language: ja
機能: 会員の送料を無料にする

  要件:
  - [人] 会員が、買い物の途中で、送料がかからないと分かる。 「会員なら送料タダにしたい」 → member_sees_free

  決めたこと:
  - [人] 会員は、いくら買っても無料にする。 「金額は関係なし」 （理由: 「会員の得を分かりやすくしたい」） → member_any
  - [AI] 5,000円ちょうどは無料に含める。 （理由: カートが今そうなっている） → line_included

  @shipping_fee
  シナリオ: 会員は無料
    前提 会員が100円買う
    ならば 送料は0円

  @shipping_fee
  シナリオ: 会員でない人は5,000円から無料
    前提 会員でない人が5,000円買う
    ならば 送料は0円
`;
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
  `ael.Component("${c}") { title = "${c}", statement = "全体。" }\nimpl.Bind(ref.component("${c}")) { owns = [impl.glob("**")] }\n`;

export const SCENARIOS = `# language: ja\n機能: 送料\n\n${HANDOVER.slice(HANDOVER.indexOf("  @shipping_fee"))}`;

import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ael, installAel } from "./ael.ts";
import { CONFIG, HOME } from "./config.ts";

const SKILLS = fileURLToPath(new URL("../skills", import.meta.url));

const START = `# Quintael の設定
models: ${HOME}/models    # Quint のモデル（名前.qnt）と、その使い方（名前.yml）
tests: ${HOME}/tests      # generate が作るテスト群
seed: 1                    # 手順を探す乱数の種。random にすると毎回変わる
# test: npm test           # check の最後に流すコマンド
`;

// AEL wants every source file to belong to a part, so a product not split yet is one.
const WHOLE = `import ael
import ael.impl
import ael.ref

ael.Component("product") {
    title = "Product"
    statement = "The whole product, until it is split into parts."
}
impl.Bind(ref.component("product")) { owns = [impl.glob("**")] }
`;

/** Sets a repository up. What is there already is left as it is, unless a skill is to be `renew`ed. */
export async function init(root: string, skills: string, renew: boolean): Promise<string[]> {
  const said: string[] = [];
  const put = async (path: string, text: string, over = false) => {
    const now = await readFile(join(root, path), "utf8").catch(() => undefined);
    if (now === text) return;
    if (now !== undefined && !over) {
      said.push(`そのまま: ${path}（中身が違います）`);
      return;
    }
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text);
    said.push(`${now === undefined ? "作成" : "更新"}: ${path}`);
  };
  if (!existsSync(join(root, CONFIG))) await put(CONFIG, START);
  await put(`${HOME}/.gitignore`, "bin/\n");
  for (const name of (await readdir(SKILLS)).sort())
    await put(
      join(skills, name, "SKILL.md"),
      await readFile(join(SKILLS, name, "SKILL.md"), "utf8"),
      renew,
    );
  if (await installAel(root)) said.push("導入: AEL");
  if (!existsSync(join(root, ".ael"))) {
    const r = await ael(root, ["init"]);
    if (r.code !== 0) throw new Error(`ael init が失敗しました:\n${r.out.trim()}`);
    said.push("作成: .ael/");
  }
  if (!(await readdir(join(root, ".ael"))).some((f) => f.endsWith(".k")))
    await put(".ael/system.k", WHOLE);
  return said;
}

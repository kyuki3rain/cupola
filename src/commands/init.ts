import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CONFIG } from "../config.ts";
import { rootOf } from "../git.ts";

const SKILLS = fileURLToPath(new URL("../../skills", import.meta.url));
const PLACE = ".claude/skills";

const START = `mode: local            # local か github
driver: web            # web（画面）/ http（API）/ stdio（コマンド）
start: npm run dev     # 立ち上げ方。web と http には環境変数 PORT を渡す
# try: npm run dev     # cupola try で立てるもの。省くと start
# test: npm test       # 製品自身のテスト。終了コード 0 で通ったとみる
# base: main           # エピックが始まり、入るブランチ。省くと origin の既定ブランチ
timeouts:
  wait: 9m             # 人を待つ一回の長さ。過ぎたら AI が待ち直す
`;

/** Sets a repository up. A file that is already there and differs is left, unless skills are renewed. */
export async function initCommand(cwd: string, renew: boolean): Promise<void> {
  const root = await rootOf(cwd);
  const put = async (path: string, text: string, overwrite: boolean) => {
    const now = await readFile(join(root, path), "utf8").catch(() => undefined);
    if (now === text) return;
    if (now !== undefined && !overwrite) {
      const how = path === CONFIG ? "" : "（新しくするなら --renew-skills）";
      return console.log(`そのまま: ${path}${how}`);
    }
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text);
    console.log(`${now === undefined ? "作成" : "更新"}: ${path}`);
  };
  await put(CONFIG, START, false);
  for (const skill of (await readdir(SKILLS)).sort())
    for (const file of (await readdir(join(SKILLS, skill))).sort())
      await put(join(PLACE, skill, file), await readFile(join(SKILLS, skill, file), "utf8"), renew);
  console.log(`\n次: ${CONFIG} を製品に合わせ、コミットしてベースブランチに入れてください`);
}

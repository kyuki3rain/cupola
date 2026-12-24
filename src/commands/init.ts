import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { BETA_SKILL, betaSkills } from "../beta.ts";
import { CONFIG, languageAt } from "../config.ts";
import { rootOf } from "../git.ts";
import { speak, t } from "../say.ts";

const SKILLS = fileURLToPath(new URL("../../skills", import.meta.url));
const PLACE = ".claude/skills";

const start = (language: string) => {
  const note = (en: string, ja: string) => `# ${t(en, ja)}`;
  return `language: ${language}${" ".repeat(Math.max(1, 13 - language.length))}${note("what people read is written in this", "人が読むものを書く言語")}
mode: local            ${note("local or github", "local か github")}
driver: web            ${note("web (screens) / http (API) / stdio (commands)", "web（画面）/ http（API）/ stdio（コマンド）")}
start: npm run dev     ${note("how to start it; web and http are given PORT in the environment", "立ち上げ方。web と http には環境変数 PORT を渡す")}
# try: npm run dev     ${note("what cupola try stands up; start when left out", "cupola try で立てるもの。省くと start")}
# test: npm test       ${note("the product's own tests; exit code 0 is a pass", "製品自身のテスト。終了コード 0 で通ったとみる")}
# base: main           ${note("the branch epics start from and merge into; origin's default when left out", "エピックが始まり、マージされるブランチ。省くと origin の既定ブランチ")}
timeouts:
  wait: 9m             ${note("how long one wait for people is; the AI then waits again", "人を待つ一回の長さ。過ぎたら AI が待ち直す")}
`;
};

/** Sets a repository up. A file that is already there and differs is left, unless skills are renewed. */
export async function initCommand(
  cwd: string,
  renew: boolean,
  language: string | undefined,
): Promise<void> {
  if (language !== undefined) speak(language);
  const root = await rootOf(cwd);
  const put = async (path: string, text: string, overwrite: boolean) => {
    const now = await readFile(join(root, path), "utf8").catch(() => undefined);
    if (now === text) return;
    if (now !== undefined && !overwrite) {
      const how =
        path === CONFIG
          ? ""
          : t(" (--renew-skills makes it new)", "（新しくするなら --renew-skills）");
      return console.log(`${t("Left as it is", "そのまま")}: ${path}${how}`);
    }
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text);
    console.log(`${now === undefined ? t("Made", "作成") : t("Renewed", "更新")}: ${path}`);
  };
  await put(CONFIG, start(language ?? (await languageAt(cwd))), false);
  const extra = betaSkills();
  for (const from of extra ? [SKILLS, extra] : [SKILLS])
    for (const skill of (await readdir(from)).sort())
      for (const file of (await readdir(join(from, skill))).sort())
        await put(join(PLACE, skill, file), await readFile(join(from, skill, file), "utf8"), renew);
  if (renew && !extra) await dropBetaSkills(root);
  console.log(
    t(
      `\nNext: fit ${CONFIG} to the product, commit, and get it into the base branch`,
      `\n次: ${CONFIG} を製品に合わせ、コミットしてベースブランチに入れてください`,
    ),
  );
}

/** Takes away what a prerelease build had put there and this one does not have. */
async function dropBetaSkills(root: string): Promise<void> {
  for (const skill of (await readdir(join(root, PLACE))).sort()) {
    const text = await readFile(join(root, PLACE, skill, "SKILL.md"), "utf8").catch(() => "");
    if (!text.split("\n").includes(BETA_SKILL)) continue;
    await rm(join(root, PLACE, skill), { recursive: true });
    console.log(`${t("Removed", "削除")}: ${join(PLACE, skill)}`);
  }
}

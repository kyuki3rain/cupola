import { spawnSync } from "node:child_process";

export class Stop extends Error {}

export function run(cmd: string, args: string[], cwd: string, env: Record<string, string> = {}) {
  // 日本語の名前のファイルを、git が引用符と数字に変えないように。
  const all = cmd === "git" ? ["-c", "core.quotepath=false", ...args] : args;
  const r = spawnSync(cmd, all, { cwd, encoding: "utf8", maxBuffer: 1 << 28, env: { ...process.env, ...env } });
  if (r.error) throw new Stop(`${cmd} を動かせません: ${r.error.message}`);
  return { code: r.status ?? 1, out: r.stdout, err: r.stderr };
}

/** プロジェクトが設定に書いたコマンド。`out` は、標準出力とエラーを出た順に混ぜたもの。 */
export function shell(command: string, cwd: string, env: Record<string, string> = {}): { code: number; out: string } {
  const r = run("sh", ["-c", `{ ${command}\n} 2>&1`], cwd, env);
  return { code: r.code, out: r.out.replace(/\x1b\[[0-9;]*m/g, "").trimEnd() };
}
export const tail = (text: string, lines: number) => text.split("\n").slice(-lines).map((l) => `    ${l}`).join("\n");

export function git(cwd: string, ...args: string[]): string {
  const r = run("git", args, cwd);
  if (r.code !== 0) throw new Stop(`git ${args[0]} が失敗しました（${cwd}）\n${(r.err || r.out).trim()}`);
  return r.out.trimEnd();
}
export const gitOk = (cwd: string, ...args: string[]) => run("git", args, cwd).code === 0;

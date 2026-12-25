import { spawnSync } from "node:child_process";

export class Stop extends Error {}

export function run(cmd: string, args: string[], cwd: string, env: Record<string, string> = {}) {
  const r = spawnSync(cmd, args, { cwd, encoding: "utf8", maxBuffer: 1 << 28, env: { ...process.env, ...env } });
  if (r.error) throw new Stop(`${cmd} を動かせません: ${r.error.message}`);
  return { code: r.status ?? 1, out: r.stdout, err: r.stderr };
}

/** プロジェクトが設定に書いたコマンド。出力はそのまま流す。 */
export function shell(command: string, cwd: string, env: Record<string, string> = {}): number {
  const r = spawnSync(command, { cwd, shell: true, stdio: ["ignore", 2, 2], env: { ...process.env, ...env } });
  return r.status ?? 1;
}

export function git(cwd: string, ...args: string[]): string {
  const r = run("git", args, cwd);
  if (r.code !== 0) throw new Stop(`git ${args[0]} が失敗しました（${cwd}）\n${(r.err || r.out).trim()}`);
  return r.out.trimEnd();
}
export const gitOk = (cwd: string, ...args: string[]) => run("git", args, cwd).code === 0;

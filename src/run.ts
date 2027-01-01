import { spawn, spawnSync } from "node:child_process";

export class Stop extends Error {}

// 人の git の設定で、読む形が変わらないように。quotepath は、日本語の名前を数字に変えないため。
const GIT = ["core.quotepath=false", "color.ui=false", "color.diff=false", "color.status=false", "diff.noprefix=false", "diff.mnemonicPrefix=false"].flatMap((c) => ["-c", c]);
export function run(cmd: string, args: string[], cwd: string, env: Record<string, string> = {}) {
  const all = cmd === "git" ? [...GIT, ...args.slice(0, 1), ...(args[0] === "diff" ? ["--no-ext-diff"] : []), ...args.slice(1)] : args;
  const r = spawnSync(cmd, all, { cwd, encoding: "utf8", maxBuffer: 1 << 28, env: { ...process.env, ...env } });
  if (r.error) throw new Stop(`${cmd} を動かせません: ${r.error.message}`);
  return { code: r.status ?? 1, out: r.stdout, err: r.stderr };
}

/** プロジェクトが設定に書いたコマンド。`out` は、標準出力とエラーを出た順に混ぜたもの。 */
export function shell(command: string, cwd: string, env: Record<string, string> = {}): { code: number; out: string } {
  const r = run("sh", ["-c", `{ ${command}\n} 2>&1`], cwd, env);
  return { code: r.code, out: clean(r.out) };
}

/** 途中で止められた。 */
export class Halted extends Stop {}
/**
 * 終わらないかもしれないコマンドを、上限を付けて動かす。上限を超えた時と、自分が止められた時は、コマンドが起動したものも全部止める。
 * 同期で待つと、その間に来た Ctrl-C で後片付けができないので、ここだけ非同期。
 */
export function shellFor(command: string, cwd: string, env: Record<string, string>, limit: number): Promise<{ code: number; out: string; late: boolean }> {
  return new Promise((done, fail) => {
    // 別のグループにして、孫のプロセスまで一度に止める。
    const p = spawn("sh", ["-c", `{ ${command}\n} 2>&1`], { cwd, env: { ...process.env, ...env }, detached: true, stdio: ["ignore", "pipe", "inherit"] });
    const chunks: Buffer[] = [];
    let size = 0;
    let late = false;
    let halted: Stop | undefined;
    const send = (signal: NodeJS.Signals) => {
      try {
        process.kill(-p.pid!, signal);
      } catch {}
    };
    let last: NodeJS.Timeout | undefined;
    const force = () => {
      send("SIGKILL");
      p.stdout.destroy();
    };
    // 先に頼んで、テストの道具に片付けさせる。2秒で終わらないか、もう一度言われたら、強制的に止める。
    const kill = () => {
      if (last) return force();
      last = setTimeout(force, 2000);
      send("SIGTERM");
    };
    const halt = () => {
      halted ??= new Halted("途中で止められました");
      kill();
    };
    const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
    for (const s of signals) process.on(s, halt);
    const timer = setTimeout(() => {
      late = true;
      kill();
    }, limit);
    p.stdout.on("data", (c: Buffer) => {
      chunks.push(c);
      size += c.length;
      if (size <= 1 << 28) return;
      halted ??= new Stop(`出力が多すぎるので止めました（${command}）`);
      force();
    });
    const end = () => {
      clearTimeout(timer);
      if (last) clearTimeout(last);
      // 頼んでも残ったもの。
      if (late || halted) send("SIGKILL");
      for (const s of signals) process.off(s, halt);
    };
    p.on("error", (e) => {
      end();
      fail(new Stop(`sh を動かせません: ${e.message}`));
    });
    // テストが終わったのに、残ったサーバーが出力を持ったままのことがある。
    p.on("exit", () => (last ??= setTimeout(force, 2000)));
    p.on("close", (code) => {
      end();
      if (halted) fail(halted);
      else done({ code: code ?? 1, out: clean(Buffer.concat(chunks).toString("utf8")), late });
    });
  });
}
const clean = (out: string) => out.replace(/\x1b\[[0-9;]*m/g, "").trimEnd();
/** 人に見せる長さ。 */
export const lengthOf = (ms: number) => (ms < 120_000 ? `${Math.round(ms / 1000)}秒` : `${Math.round(ms / 60_000)}分`);
export const tail = (text: string, lines: number) => text.split("\n").slice(-lines).map((l) => `    ${l}`).join("\n");

export function git(cwd: string, ...args: string[]): string {
  const r = run("git", args, cwd);
  if (r.code !== 0) throw new Stop(`git ${args[0]} が失敗しました（${cwd}）\n${(r.err || r.out).trim()}`);
  return r.out.trimEnd();
}
export const gitOk = (cwd: string, ...args: string[]) => run("git", args, cwd).code === 0;

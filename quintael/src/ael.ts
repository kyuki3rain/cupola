import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { HOME } from "./config.ts";
import { inTemp } from "./quint.ts";

const VERSION = "0.3.0";
const RELEASE = `https://github.com/0xff-ai/ael/releases/download/v${VERSION}`;
/** The official builds, by the platform's name in Node. */
const BUILDS: Record<string, [string, string]> = {
  "darwin-arm64": [
    "ael-aarch64-apple-darwin.tar.gz",
    "28706e5ec4373fa09a58b8ffcd8683aee5a4ae2543779331ee842958372fa016",
  ],
  "darwin-x64": [
    "ael-x86_64-apple-darwin.tar.gz",
    "0ecb43e3bdb0d7b90b42e49e941dd3ab46d9cfb72e8fce1822fe172a442202cd",
  ],
  "linux-arm64": [
    "ael-aarch64-unknown-linux-gnu.tar.gz",
    "09456de5f2de2560cd496b8509034458077e1db5ab458e19edc652a643d38ecb",
  ],
  "linux-x64": [
    "ael-x86_64-unknown-linux-gnu.tar.gz",
    "77fb50379f891f3ae3923cd16dbd9d64b5da8dfcbc3b19fc58583ac9240c4b4c",
  ],
};

/** `QUINTAEL_AEL` names one installed another way. */
export const aelPath = (root: string) =>
  process.env.QUINTAEL_AEL ?? join(root, HOME, "bin", `ael-${VERSION}`);

export function run(
  command: string,
  args: string[],
  cwd: string,
): Promise<{ code: number; stdout: string; out: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      { cwd, maxBuffer: 1 << 26, env: { ...process.env, AEL_NO_DAEMON: "1", NO_COLOR: "1" } },
      (e, stdout, stderr) => {
        if (e && typeof e.code !== "number") reject(e);
        else resolve({ code: e ? Number(e.code) : 0, stdout, out: stdout + stderr });
      },
    );
  });
}

export function ael(root: string, args: string[]) {
  const path = aelPath(root);
  if (!existsSync(path)) throw new Error("AEL が入っていません（quintael init）");
  return run(path, args, root);
}

/** Puts the official build in place, once its checksum is the one known here. */
export async function installAel(root: string): Promise<boolean> {
  const path = aelPath(root);
  if (existsSync(path)) return false;
  const [file, sum] = BUILDS[`${process.platform}-${process.arch}`] ?? [];
  if (!file || process.env.QUINTAEL_AEL !== undefined)
    throw new Error(`AEL ${VERSION} を自分で入れて、環境変数 QUINTAEL_AEL で場所を教えてください`);
  const response = await fetch(`${RELEASE}/${file}`);
  if (!response.ok) throw new Error(`AEL を取れません: ${response.status} ${RELEASE}/${file}`);
  const body = Buffer.from(await response.arrayBuffer());
  const got = createHash("sha256").update(body).digest("hex");
  if (got !== sum) throw new Error(`${file} のチェックサムが違うので、入れるのをやめました`);
  await mkdir(join(root, HOME, "bin"), { recursive: true });
  await inTemp(async (dir) => {
    await writeFile(join(dir, file), body);
    const r = await run("tar", ["-xzf", file], dir);
    if (r.code !== 0) throw new Error(`${file} を開けません:\n${r.out}`);
    const found = ["ael", `${file.replace(".tar.gz", "")}/ael`].find((f) =>
      existsSync(join(dir, f)),
    );
    if (!found) throw new Error(`${file} に ael がありません`);
    await writeFile(`${path}.new`, await readFile(join(dir, found)));
  });
  await chmod(`${path}.new`, 0o755);
  await rename(`${path}.new`, path);
  return true;
}

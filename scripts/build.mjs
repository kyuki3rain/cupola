// Makes dist/. What is in src/beta/ goes only into a build whose version has a prerelease part
// (0.4.0-beta.1): a released one does not hold it at all, rather than holding it switched off.
//   node scripts/build.mjs [--out <folder>] [--version <version>]
import { execFileSync } from "node:child_process";
import { cpSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const root = fileURLToPath(new URL("..", import.meta.url));
const { values } = parseArgs({ options: { out: { type: "string" }, version: { type: "string" } } });
const out = values.out ? resolve(values.out) : join(root, "dist");
const { version = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version } = values;

rmSync(out, { recursive: true, force: true });
const tsc = join(root, "node_modules/typescript/bin/tsc");
execFileSync(process.execPath, [tsc, "-p", "tsconfig.build.json", "--outDir", out], {
  cwd: root,
  stdio: "inherit",
});
if (version.split("+")[0].includes("-"))
  cpSync(join(root, "src/beta/skills"), join(out, "beta/skills"), { recursive: true });
else rmSync(join(out, "beta"), { recursive: true, force: true });

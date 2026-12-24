import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "../exec.ts";
import { t } from "../say.ts";
import { asRecord, differences } from "./compare.ts";
import type { Driver, Session } from "./driver.ts";

const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
const tidy = (v: unknown) => (typeof v === "string" ? v.replace(/\r\n/g, "\n").trim() : v);

/**
 * Standard input and output: input is the arguments and standard input, output the standard
 * output, standard error and exit code. A session is one home directory, so what one run keeps
 * on disk is there for the next.
 */
export function stdioDriver(command: string, cwd: string): Driver {
  return {
    async open(): Promise<Session> {
      const home = await mkdtemp(join(tmpdir(), "cupola-home-"));
      return {
        async send(input) {
          const x = asRecord(input, "input");
          const args = (x.args ?? []) as unknown[];
          if (!Array.isArray(args))
            throw new Error(t("input.args is a list", "input.args は列です"));
          const line = [command, ...args.map((a) => quote(String(a)))].join(" ");
          const r = await run("sh", ["-c", line], {
            cwd,
            env: { HOME: home, CUPOLA_HOME: home },
            input: typeof x.stdin === "string" ? x.stdin : "",
            timeoutMs: 20000,
            group: true,
          });
          return { stdout: r.stdout, stderr: r.stderr, exit: r.code };
        },
        async check(expected, actual) {
          return differences(
            asRecord(expected, "output"),
            actual as Record<string, unknown>,
            ["stdout", "stderr", "exit"],
            (_, v) => tidy(v),
          );
        },
        close: () => rm(home, { recursive: true, force: true }),
      };
    },
    async dispose() {},
  };
}

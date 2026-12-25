import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parse } from "yaml";
import { mainCheckout, originDefault, rootOf } from "./git.ts";
import { t } from "./say.ts";

export const CONFIG = ".cupola/config.yaml";

export type Mode = "local" | "github";
export type Driver = "http" | "stdio" | "web";

export interface Config {
  /** What people read is written in it: by Cupola in English or Japanese, by the AI in any. */
  language: string;
  mode: Mode;
  /** The branch epics start from and merge into; git's own default when unset. */
  base?: string;
  driver: Driver;
  /** Starts the component. http and web get PORT; stdio appends each example's args. */
  start: string;
  /** What `cupola try` runs; `start` when unset. */
  try?: string;
  /** The product's own tests (`npm test`), run by `cupola test` with the behaviors. */
  test?: string;
  /** Checks the behavior itself; `npx quintael check` when unset and there is an .ael folder. */
  check?: string;
  /** Makes the test cases anew; `npx quintael generate` when unset and there is a .quintael folder. */
  generate?: string;
  /** How long any command may run before Cupola stops it. */
  timeout: number;
  /** How long a command may run, where it differs from `timeout`. */
  timeouts: Partial<Record<Command, number>>;
}

export const COMMANDS = [
  "case",
  "epic",
  "test",
  "try",
  "review",
  "unsay",
  "answer",
  "status",
  "wait",
  "sort",
  "ask",
  "withdraw",
  "settle",
  "reopen",
  "merge",
] as const;
export type Command = (typeof COMMANDS)[number];

const DEFAULT_TIMEOUT = "10m";
/** People may be away for hours, and stopping only means waiting again. */
const PEOPLE = 8 * 3_600_000;
const ENGLISH = "en";

/** Milliseconds of a duration such as 90s, 10m or 1h. */
export function parseDuration(v: unknown, key: string): number {
  const m = /^(\d+)\s*(s|m|h)$/.exec(String(v).trim());
  if (!m?.[1] || !m[2])
    throw new Error(
      `${CONFIG}: ${t(`write ${key} as 90s, 10m or 1h`, `${key} は 90s・10m・1h のように書いてください`)}`,
    );
  return Number(m[1]) * { s: 1000, m: 60_000, h: 3_600_000 }[m[2] as "s" | "m" | "h"];
}

export const describeDuration = (ms: number): string =>
  ms % 3_600_000 === 0
    ? `${ms / 3_600_000}h`
    : ms % 60_000 === 0
      ? `${ms / 60_000}m`
      : `${ms / 1000}s`;

/**
 * The time limit of one command. `try` has none unless it is given its own: a prototype stays up
 * for as long as people may want to look at it. `wait` waits for people, not for a command.
 */
export const limitOf = (config: Config, command: Command): number | undefined =>
  config.timeouts[command] ??
  (command === "try" ? undefined : command === "wait" ? PEOPLE : config.timeout);

const oneOf = <T extends string>(v: unknown, xs: readonly T[], key: string): T => {
  if (typeof v === "string" && (xs as readonly string[]).includes(v)) return v as T;
  throw new Error(
    `${CONFIG}: ${t(`${key} is one of ${xs.join(" / ")}`, `${key} は ${xs.join(" / ")} のどれかです`)}`,
  );
};

const text = (v: unknown, key: string): string => {
  if (typeof v === "string" && v.trim() !== "") return v;
  throw new Error(`${CONFIG}: ${t(`${key} is missing`, `${key} を書いてください`)}`);
};

export function parseConfig(source: string): Config {
  const raw = (parse(source) ?? {}) as Record<string, unknown>;
  const commands = ["start", "try", "test", "check", "generate"];
  const known = ["language", "mode", "base", "driver", ...commands, "timeout", "timeouts"];
  const unknown = Object.keys(raw).filter((k) => !known.includes(k));
  if (unknown.length > 0)
    throw new Error(`${CONFIG}: ${t("unknown keys", "知らない項目")} ${unknown.join(", ")}`);
  const config: Config = {
    language: text(raw.language ?? ENGLISH, "language"),
    mode: oneOf(raw.mode ?? "local", ["local", "github"] as const, "mode"),
    driver: oneOf(raw.driver, ["http", "stdio", "web"] as const, "driver"),
    start: text(raw.start, "start"),
    timeout: parseDuration(raw.timeout ?? DEFAULT_TIMEOUT, "timeout"),
    timeouts: {},
  };
  if (raw.timeouts !== undefined) {
    if (!raw.timeouts || typeof raw.timeouts !== "object" || Array.isArray(raw.timeouts)) {
      throw new Error(
        `${CONFIG}: ${t("timeouts pairs commands with times (such as test: 30m)", "timeouts はコマンドの名前と時間の組です（例: test: 30m）")}`,
      );
    }
    for (const [command, v] of Object.entries(raw.timeouts)) {
      if (!(COMMANDS as readonly string[]).includes(command)) {
        throw new Error(
          `${CONFIG}: ${t("unknown command in timeouts", "timeouts に知らないコマンド")} ${command} (${COMMANDS.join(" / ")})`,
        );
      }
      config.timeouts[command as Command] = parseDuration(v, `timeouts.${command}`);
    }
  }
  if (raw.base !== undefined) config.base = text(raw.base, "base");
  if (raw.try !== undefined) config.try = text(raw.try, "try");
  if (raw.test !== undefined) config.test = text(raw.test, "test");
  if (raw.check !== undefined) config.check = text(raw.check, "check");
  if (raw.generate !== undefined) config.generate = text(raw.generate, "generate");
  return config;
}

export async function loadConfig(root: string): Promise<Config> {
  let source: string;
  try {
    source = await readFile(join(root, CONFIG), "utf8");
  } catch {
    throw new Error(
      t(
        `There is no ${CONFIG} (cupola init makes one)`,
        `${CONFIG} がありません（cupola init で置けます）`,
      ),
    );
  }
  return parseConfig(source);
}

/** The language set for the repository a command is run in, whatever else its configuration holds. */
export async function languageAt(cwd: string): Promise<string> {
  try {
    const source = await readFile(join(await mainCheckout(await rootOf(cwd)), CONFIG), "utf8");
    const { language } = (parse(source) ?? {}) as { language?: unknown };
    return typeof language === "string" ? language : ENGLISH;
  } catch {
    return ENGLISH; // Not set up yet, or not readable: the command itself says what is wrong.
  }
}

/** The base branch: the configured one, else origin's default, else main. */
export async function baseOf(root: string, config: Config): Promise<string> {
  return config.base ?? (await originDefault(root)) ?? "main";
}

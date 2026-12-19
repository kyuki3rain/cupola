import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parse } from "yaml";
import { originDefault } from "./git.ts";

export const CONFIG = ".cupola/config.yaml";

export type Mode = "local" | "github";
export type Driver = "http" | "stdio" | "web";

export interface Config {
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
}

const oneOf = <T extends string>(v: unknown, xs: readonly T[], key: string): T => {
  if (typeof v === "string" && (xs as readonly string[]).includes(v)) return v as T;
  throw new Error(`${CONFIG}: ${key} は ${xs.join(" / ")} のどれかです`);
};

const text = (v: unknown, key: string): string => {
  if (typeof v === "string" && v.trim() !== "") return v;
  throw new Error(`${CONFIG}: ${key} を書いてください`);
};

export function parseConfig(source: string): Config {
  const raw = (parse(source) ?? {}) as Record<string, unknown>;
  const known = ["mode", "base", "driver", "start", "try", "test"];
  const unknown = Object.keys(raw).filter((k) => !known.includes(k));
  if (unknown.length > 0) throw new Error(`${CONFIG}: 知らない項目 ${unknown.join(", ")}`);
  const config: Config = {
    mode: oneOf(raw.mode ?? "local", ["local", "github"] as const, "mode"),
    driver: oneOf(raw.driver, ["http", "stdio", "web"] as const, "driver"),
    start: text(raw.start, "start"),
  };
  if (raw.base !== undefined) config.base = text(raw.base, "base");
  if (raw.try !== undefined) config.try = text(raw.try, "try");
  if (raw.test !== undefined) config.test = text(raw.test, "test");
  return config;
}

export async function loadConfig(root: string): Promise<Config> {
  let source: string;
  try {
    source = await readFile(join(root, CONFIG), "utf8");
  } catch {
    throw new Error(`${CONFIG} がありません（README の「設定」を見てください）`);
  }
  return parseConfig(source);
}

/** The base branch: the configured one, else origin's default, else main. */
export async function baseOf(root: string, config: Config): Promise<string> {
  return config.base ?? (await originDefault(root)) ?? "main";
}

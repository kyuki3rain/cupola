import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Ctx } from "./epics.ts";

/** What a prerelease build has on top. A released build does not hold the folder. */
export interface Beta {
  usage: () => string;
  commands: Record<string, (ctx: Ctx, args: string[]) => Promise<void>>;
  /** Said once an epic is merged. */
  afterMerge: (ctx: Ctx, id: string) => string | undefined;
}

const FOLDER = new URL("./beta/", import.meta.url);
/** The line by which a skill of a prerelease build is known where it was put. */
export const BETA_SKILL = "<!-- cupola:beta -->";
export const betaSkills = (): string | undefined =>
  existsSync(FOLDER) ? fileURLToPath(new URL("skills", FOLDER)) : undefined;
export const loadBeta = async (): Promise<Beta | undefined> =>
  existsSync(FOLDER) ? (await import("./beta/index.ts")).beta : undefined;

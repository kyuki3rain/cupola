import { z } from "zod";
import type { Problem } from "./check.js";
import { parseFrontMatter } from "./frontmatter.js";

/**
 * The e2e profile: `.kiro/steering/e2e.md`. The CLI
 * reads only its front matter and each environment's `kind` and `pool`, for the
 * locks of shared environments; agents read the rest.
 */

export const E2E_PROFILE = ".kiro/steering/e2e.md";

const PRECISE = "<!-- precise layer -->";

/** A line without its HTML comments, and whether a comment is still open at its end. */
export function stripComments(line: string, open: boolean): [string, boolean] {
  let out = "";
  let rest = line;
  let comment = open;
  while (rest !== "") {
    if (comment) {
      const end = rest.indexOf("-->");
      if (end < 0) return [out, true];
      rest = rest.slice(end + 3);
      comment = false;
    } else {
      const start = rest.indexOf("<!--");
      if (start < 0) return [out + rest, false];
      out += rest.slice(0, start);
      rest = rest.slice(start + 4);
      comment = true;
    }
  }
  return [out, comment];
}

const KINDS = ["emulator", "isolated", "shared"] as const;
export type EnvironmentKind = (typeof KINDS)[number];

export interface Environment {
  /** `<component>.<environment>`. */
  id: string;
  component: string;
  kind: EnvironmentKind | undefined;
  pool: string | undefined;
  /** Other components whose code it runs (`covers`), without any note after them. */
  covers: string[];
  line: number;
}

export interface Profile {
  front: unknown;
  environments: Environment[];
  /** Entry headings (`###`) of the precise layer that are not `<component>.<environment>`. */
  strays: { text: string; line: number }[];
}

const Front = z.object({
  kind: z.literal("e2e"),
  method: z.number().int(),
  components: z.array(z.string().min(1)),
});

const ENV_ID = /^([a-z0-9]+(?:-[a-z0-9]+)*)\.([a-z0-9]+(?:-[a-z0-9]+)*)$/;
const FIELD = /^-\s+([a-z][a-z0-9-]*):\s*(.*)$/;

export function parseProfile(raw: string): Profile {
  const text = raw.replace(/^﻿/, "").replace(/\r\n?/g, "\n");
  const { data, body } = parseFrontMatter(text);
  const offset = text.slice(0, text.length - body.length).split("\n").length - 1;
  const environments: Environment[] = [];
  const strays: { text: string; line: number }[] = [];
  let precise = false;
  let comment = false;
  let current: Environment | undefined;
  body.split("\n").forEach((original, i) => {
    if (!comment && original.trim() === PRECISE) {
      precise = true;
      return;
    }
    let line: string;
    [line, comment] = stripComments(original, comment);
    if (!precise) return;
    const heading = /^(#{1,6})\s+(\S+)/.exec(line);
    if (heading) {
      const id = (heading[2] ?? "").replace(/^`(.*)`$/, "$1");
      const m = ENV_ID.exec(id);
      if (!m && heading[1] === "###") strays.push({ text: id, line: offset + i + 1 });
      current = m
        ? {
            id,
            component: m[1] ?? "",
            kind: undefined,
            pool: undefined,
            covers: [],
            line: offset + i + 1,
          }
        : undefined;
      if (current) environments.push(current);
      return;
    }
    const field = FIELD.exec(line);
    if (!field || !current) return;
    const value = (field[2] ?? "").trim();
    if (field[1] === "kind")
      current.kind = (KINDS as readonly string[]).includes(value)
        ? (value as EnvironmentKind)
        : undefined;
    if (field[1] === "pool" && value !== "") current.pool = value;
    if (field[1] === "covers")
      current.covers = (value.split(/[(（]|\s[—–-]\s/)[0] ?? "")
        .replace(/[[\]`]/g, "")
        .split(/[,、\s]+/)
        .filter((c) => c !== "");
  });
  return { front: data, environments, strays };
}

/** What `cupola check` lints in the e2e profile. */
export function checkProfile(
  raw: string,
  components: string[],
  /** The components of this repository: each repository's profile lists its own. */
  own: string[] = components,
): Problem[] {
  const problems: Problem[] = [];
  const p = (message: string, line?: number) =>
    problems.push({ file: E2E_PROFILE, ...(line ? { line } : {}), message });
  const profile = parseProfile(raw);
  const front = Front.safeParse(profile.front);
  if (!front.success) {
    for (const issue of front.error.issues)
      p(`front matter ${issue.path.join(".") || "(root)"}: ${issue.message}`);
  }
  for (const c of front.success ? front.data.components : []) {
    if (!components.includes(c)) p(`components: ${c} is not a configured component`);
  }
  for (const s of profile.strays)
    p(`${s.text}: an environment's heading is \`### <component>.<environment>\``, s.line);
  const seen = new Set<string>();
  for (const e of profile.environments) {
    if (seen.has(e.id)) p(`${e.id} is listed twice`, e.line);
    seen.add(e.id);
    if (!components.includes(e.component))
      p(`${e.id}: ${e.component} is not a configured component`, e.line);
    else if (!own.includes(e.component))
      p(`${e.id}: ${e.component} lives in another repository, whose own profile lists it`, e.line);
    if (!e.kind) p(`${e.id}: kind must be one of ${KINDS.join(", ")}`, e.line);
    if (e.pool && e.kind !== "shared") p(`${e.id}: only a shared environment has a pool`, e.line);
    for (const c of e.covers)
      if (!components.includes(c))
        p(`${e.id}: covers ${c}, which is not a configured component`, e.line);
  }
  return problems;
}

/**
 * The shared environments a need may take: one environment by its id, or any
 * shared environment of a pool (`pool:<name>`). Emulators and isolated
 * environments need no lock, so a need for one takes nothing.
 */
export function candidatesOf(profile: Profile, need: string): Environment[] | undefined {
  if (need.startsWith("pool:")) {
    const pool = need.slice(5);
    const members = profile.environments.filter((e) => e.kind === "shared" && e.pool === pool);
    return members.length > 0 ? members : undefined;
  }
  const env = profile.environments.find((e) => e.id === need);
  if (!env) return undefined;
  return env.kind === "shared" ? [env] : [];
}

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";

/**
 * The cc-sdd spec engine: a dependency, not
 * vendored. Cupola runs it at a pinned version into a temporary directory,
 * takes its skills and settings, and applies its own declarative patches.
 */

export const CC_SDD_VERSION = "3.1.0";

/**
 * What cc-sdd writes at CC_SDD_VERSION in ENGINE_LANGUAGE, as `digest` computes it: a
 * check that the package npx fetched is the one Cupola was built against.
 */
export const CC_SDD_DIGEST =
  "sha256:3c39d72500e753fba922f39a4917f8283b526b892c6bb01772feaaa7d833ee23";

/** A digest of the files taken, by path and content. */
export function digest(files: EngineFile[]): string {
  const hash = createHash("sha256");
  for (const f of [...files].sort((a, b) => (a.path < b.path ? -1 : 1))) {
    hash.update(f.path).update("\0").update(f.content).update("\0");
  }
  return `sha256:${hash.digest("hex")}`;
}

/**
 * The language the spec engine is installed and run in. Its files are read
 * only by agents, so they are English whatever `language` is: `language` is
 * the language of what humans read.
 */
export const ENGINE_LANGUAGE = "en";

/** The languages cc-sdd's `--lang` accepts. */
export const CC_SDD_LANGUAGES = [
  "ja",
  "en",
  "zh-TW",
  "zh",
  "es",
  "pt",
  "de",
  "fr",
  "ru",
  "it",
  "ko",
  "ar",
  "el",
  "vi",
] as const;

/** Refuses a language cc-sdd cannot write, before anything is written. */
export function assertEngineLanguage(language: string): void {
  if (!(CC_SDD_LANGUAGES as readonly string[]).includes(language)) {
    throw new Error(
      `cc-sdd has no language ${language}; \`language\` must be one of ${CC_SDD_LANGUAGES.join(", ")}`,
    );
  }
}

export interface EngineFile {
  /** Path relative to the project root. */
  path: string;
  content: string;
}

/** Produces cc-sdd's files for a language, as cc-sdd itself writes them. */
export type EngineGenerator = (language: string) => Promise<EngineFile[]>;

/** Which of cc-sdd's files a project takes: its skills and settings, never its CLAUDE.md. */
export function taken(path: string): boolean {
  return /^\.claude\/skills\/kiro-[^/]+\//.test(path) || path.startsWith(".kiro/settings/");
}

async function walk(dir: string, root: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await walk(full, root)));
    else if (entry.isFile()) out.push(relative(root, full).split("\\").join("/"));
  }
  return out;
}

/** Runs `npx cc-sdd@<pinned>` into a temporary directory and reads what it wrote. */
export const runCcSdd: EngineGenerator = async (language) => {
  assertEngineLanguage(language);
  const dir = await mkdtemp(join(tmpdir(), "cupola-cc-sdd-"));
  try {
    try {
      await promisify(execFile)(
        "npx",
        ["-y", `cc-sdd@${CC_SDD_VERSION}`, "--claude-skills", "--lang", language, "--yes"],
        // npx is npx.cmd on Windows, which only a shell starts.
        {
          cwd: dir,
          maxBuffer: 16 * 1024 * 1024,
          timeout: 5 * 60_000,
          shell: process.platform === "win32",
        },
      );
    } catch (error) {
      const e = error as NodeJS.ErrnoException & { stderr?: string; killed?: boolean };
      if (e.code === "ENOENT") {
        throw new Error("npx is not on PATH: installing cc-sdd needs Node.js with npm");
      }
      if (e.killed) throw new Error(`cc-sdd ${CC_SDD_VERSION} did not finish within 5 minutes`);
      throw new Error(`cc-sdd ${CC_SDD_VERSION} failed: ${(e.stderr ?? e.message).trim()}`);
    }
    const files: EngineFile[] = [];
    for (const path of (await walk(dir, dir)).sort()) {
      if (taken(path)) files.push({ path, content: await readFile(join(dir, path), "utf8") });
    }
    if (!files.some((f) => f.path === ".claude/skills/kiro-impl/SKILL.md")) {
      throw new Error(`cc-sdd ${CC_SDD_VERSION} wrote no kiro-impl skill`);
    }
    if (language === ENGINE_LANGUAGE && digest(files) !== CC_SDD_DIGEST) {
      throw new Error(
        `cc-sdd ${CC_SDD_VERSION} wrote other files than the ones Cupola was built against (${digest(files)}, expected ${CC_SDD_DIGEST}); nothing was installed`,
      );
    }
    return files;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

const Patch = z.discriminatedUnion("kind", [
  z.strictObject({
    id: z.string(),
    file: z.string(),
    kind: z.literal("replace"),
    from: z.string(),
    to: z.string(),
  }),
  z.strictObject({
    id: z.string(),
    file: z.string(),
    kind: z.literal("append"),
    text: z.string(),
  }),
  z.strictObject({
    id: z.string(),
    file: z.string(),
    kind: z.literal("insert-before"),
    anchor: z.string(),
    text: z.string(),
  }),
]);
export type Patch = z.infer<typeof Patch>;
export const Patches = z.strictObject({ patches: z.array(Patch) });

export class PatchError extends Error {}

/** Applies one patch; a missing anchor stops the update and names the patch. */
export function applyPatch(content: string, patch: Patch): string {
  switch (patch.kind) {
    case "replace":
      if (!content.includes(patch.from)) {
        throw new PatchError(
          `patch ${patch.id}: ${patch.file} no longer contains ${JSON.stringify(patch.from)}`,
        );
      }
      // A function, so that `$` in the replacement is taken literally.
      return content.replace(patch.from, () => patch.to);
    case "append":
      return `${content.trimEnd()}\n\n${patch.text.trimEnd()}\n`;
    case "insert-before": {
      const at = content.split("\n").findIndex((l) => l.trimEnd() === patch.anchor);
      if (at < 0) {
        throw new PatchError(
          `patch ${patch.id}: ${patch.file} has no line ${JSON.stringify(patch.anchor)}`,
        );
      }
      const lines = content.split("\n");
      lines.splice(at, 0, ...patch.text.trimEnd().split("\n"), "");
      return lines.join("\n");
    }
  }
}

/** Where a spec's engine documents live (`cupola spec path`), with `/` separators. */
export function specPath(spec: string): string {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(spec)) throw new Error(`not a spec name: ${spec}`);
  return `.kiro/specs/${spec}`;
}

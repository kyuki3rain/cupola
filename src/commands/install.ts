import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { CONFIG_PATH, type Config, loadConfig, parseConfig } from "../config.js";
import { ENGINE_LANGUAGE } from "../engine/cc-sdd.js";
import { git } from "../git.js";
import { ownerOf } from "../host/github.js";
import { update } from "../install.js";
import type { Io } from "../io.js";
import { repoRoot } from "../repo.js";
import { writeInside } from "../safe-write.js";
import { identifyRepo } from "../workspace.js";

export interface InstallOptions {
  json: boolean;
  keep?: string[];
  takeNew?: string[];
  hub?: string | undefined;
  components?: string[];
  language?: string | undefined;
  tracker?: string | undefined;
  /** `init --config-file <file>`: the whole configuration, written beforehand (a scripted setup). */
  configFile?: string | undefined;
}

/** Whether this checkout is the hub's; one that cannot be told apart counts as the hub. */
async function isHub(root: string, config: Config): Promise<boolean> {
  const slug = await identifyRepo(root, config).catch(() => undefined);
  return !slug || slug.toLowerCase() === config.hub.toLowerCase();
}

/** What to do with the files just written: the skills and the manifest are part of the project. */
const COMMIT_THESE =
  "Commit these (the skills under .claude/skills and .cupola/manifest.json) so everyone has the same skills.";

/** After init: the dialogue decides the components and fills the rest. */
const INIT_NEXT =
  "in Claude Code, run `cupola-init`: it decides the components with you, sets up the tools, and writes the steering";

function report(
  io: Io,
  json: boolean,
  r: Awaited<ReturnType<typeof update>>,
  next?: string,
): number {
  if (json) io.out(JSON.stringify(next ? { ...r, next } : r));
  else {
    if (r.written.length) io.out(`wrote: ${r.written.join(", ")}`);
    if (r.kept.length) io.out(`kept: ${r.kept.join(", ")}`);
    if (r.written.length) io.out(COMMIT_THESE);
    for (const c of r.conflicts) {
      io.out(
        `conflict: ${c} was edited here and changed in Cupola; rerun with --keep ${c} or --take-new ${c}`,
      );
    }
    if (next) io.out(`next: ${next}`);
  }
  return r.conflicts.length > 0 ? 1 : 0;
}

/**
 * `cupola update [--keep <path>] [--take-new <path>]`: installs or updates the
 * files Cupola manages (skills, cc-sdd's skills and settings with Cupola's
 * patches, the CLAUDE.md section) and creates the
 * project's steering defaults once. Nothing is committed: the human reviews
 * the working tree and commits it.
 */
export async function updateCommand(io: Io, opts: InstallOptions): Promise<number> {
  const root = await repoRoot(io.cwd);
  if (!existsSync(join(root, CONFIG_PATH)))
    throw new Error(`${CONFIG_PATH} not found; run \`cupola init\` first`);
  const config = await loadConfig(root);
  return report(
    io,
    opts.json,
    await update(
      root,
      { keep: opts.keep ?? [], takeNew: opts.takeNew ?? [] },
      { language: ENGINE_LANGUAGE, ...(io.engine ? { generate: io.engine } : {}) },
      (await isHub(root, config)) ? config.paths.adr : null,
      config.workers,
    ),
  );
}

/**
 * `cupola init [--hub owner/repo] [--component name[:path[:role]]]… [--language en]
 * [--tracker files|github-issues]`: writes
 * `.cupola/config.json` and installs Cupola. The hub defaults to origin's
 * repository, and a single component to the whole repository.
 */
export async function initCommand(io: Io, opts: InstallOptions): Promise<number> {
  const root = await repoRoot(io.cwd);
  if (existsSync(join(root, CONFIG_PATH))) {
    throw new Error(
      `${CONFIG_PATH} exists; edit it, or run \`cupola update\` to install the files`,
    );
  }
  if (opts.configFile) {
    if (opts.hub || opts.components?.length || opts.language || opts.tracker)
      throw new Error(
        "--config-file holds the whole configuration; give --hub, --component, --language, and --tracker in it instead",
      );
    const text = await readFile(resolve(io.cwd, opts.configFile), "utf8");
    const config = parseConfig(text); // refuse to write what Cupola would not read
    await writeInside(root, CONFIG_PATH, `${JSON.stringify(JSON.parse(text), null, 2)}\n`);
    if (!opts.json) io.out(`wrote ${CONFIG_PATH}`);
    return report(
      io,
      opts.json,
      await update(
        root,
        {},
        { language: ENGINE_LANGUAGE, ...(io.engine ? { generate: io.engine } : {}) },
        (await isHub(root, config)) ? config.paths.adr : null,
        config.workers,
      ),
      INIT_NEXT,
    );
  }
  let hub = opts.hub;
  if (!hub) {
    const url = await git(root, ["remote", "get-url", "origin"]).catch(() => "");
    const name = /[:/][^/:]+\/([^/]+?)(?:\.git)?\/?$/.exec(url)?.[1];
    const owner = ownerOf(url);
    if (!owner || !name)
      throw new Error("cannot tell the hub from origin; give --hub <owner>/<repo>");
    hub = `${owner}/${name}`;
  }
  // Without --component, the whole repository is one component; cupola-init splits it.
  const components = (opts.components?.length ? opts.components : [basename(root)]).map((spec) => {
    const [name = "", path, ...role] = spec.split(":");
    return {
      name: name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, ""),
      ...(path ? { path } : {}),
      role: role.join(":") || (path ? `the code under ${path}` : "the whole repository"),
    };
  });
  const config = {
    version: 1,
    language: opts.language ?? "en",
    // Records are dated in one zone whoever writes them: this machine's, to confirm in cupola-init.
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    hub,
    components,
    host: { kind: "github" },
    tracker: { kind: opts.tracker ?? "github-issues" },
  };
  const text = `${JSON.stringify(config, null, 2)}\n`;
  parseConfig(text); // refuse to write what Cupola would not read
  await writeInside(root, CONFIG_PATH, text);
  if (!opts.json) io.out(`wrote ${CONFIG_PATH}`);
  return report(
    io,
    opts.json,
    await update(
      root,
      {},
      { language: ENGINE_LANGUAGE, ...(io.engine ? { generate: io.engine } : {}) },
      (await isHub(root, parseConfig(text))) ? parseConfig(text).paths.adr : null,
      parseConfig(text).workers,
    ),
    INIT_NEXT,
  );
}

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_PATHS, DEFAULT_WORKERS, type WorkerConfig } from "./config.js";
import { METHOD } from "./core/events.js";
import { WORKERS, type Worker } from "./core/phases.js";
import {
  applyPatch,
  CC_SDD_VERSION,
  type EngineGenerator,
  PatchError,
  Patches,
  runCcSdd,
} from "./engine/cc-sdd.js";
import { writeInside } from "./safe-write.js";
import { version } from "./version.js";

/**
 * Installing Cupola's files into a project and keeping them current.
 * `.cupola/manifest.json` records the hash of
 * what was installed, so a file edited locally is never overwritten silently.
 */

type Owner = "cupola" | "engine-patched" | "cupola-section" | "project";

interface Installed {
  owner: Owner;
  sha256: string;
  /** engine-patched only: the ids of the patches applied. */
  patches?: string[];
}

export interface Manifest {
  manifest: 1;
  package: string;
  method: number;
  /** The spec engine as installed. */
  engine?: { kind: "cc-sdd"; version: string; language: string };
  files: Record<string, Installed>;
}

interface PayloadFile {
  path: string;
  owner: Owner;
  content: string;
  /** engine-patched: the engine's own text, before Cupola's patches. A file equal to it is not a local edit. */
  pristine?: string;
  patches?: string[];
}

export const MANIFEST = join(".cupola", "manifest.json");
const BEGIN = "<!-- cupola:begin";
const END = "<!-- cupola:end -->";

const pkg = (path: string) => fileURLToPath(new URL(`../${path}`, import.meta.url));
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

/** cc-sdd's files with Cupola's patches applied. */
async function engineFiles(engine: EngineGenerator, language: string): Promise<PayloadFile[]> {
  const { patches } = Patches.parse(
    JSON.parse(await readFile(pkg("templates/install/cc-sdd/patches.json"), "utf8")),
  );
  const files = await engine(language);
  for (const p of patches) {
    if (!files.some((f) => f.path === p.file)) {
      throw new PatchError(`patch ${p.id}: cc-sdd ${CC_SDD_VERSION} wrote no ${p.file}`);
    }
  }
  return files.map((f) => {
    const mine = patches.filter((p) => p.file === f.path);
    return {
      path: f.path,
      owner: "engine-patched",
      content: mine.reduce(applyPatch, f.content),
      pristine: f.content,
      patches: mine.map((p) => p.id),
    };
  });
}

export type Workers = Record<Worker, WorkerConfig>;

const WORKER_ROLES: Record<Worker, string> = {
  judge:
    "Runs the work whose rightness nothing mechanical can tell: tests written from goals, designs, reviews, catalog drafts, the epic's acceptance. A wrong judgment here flows into everything after it.",
  builder:
    "Runs the work that tests tell right or wrong but that needs the wide context of the code: implementation, mutation checks, docs, answering review findings.",
  operator:
    "Runs the work whose steps are set and whose result is plain: a spec runner's loop of CLI calls, running the end-to-end checks.",
};

/** The agent a worker runs as in Claude Code: `.claude/agents/cupola-<worker>.md`, from the configuration. */
export function workerAgent(name: Worker, config: WorkerConfig): string {
  return [
    "---",
    `name: cupola-${name}`,
    `description: Cupola's ${name} worker. ${WORKER_ROLES[name]} Started by Cupola's skills, which name it; set up in .cupola/config.json (workers.${name}), and written again by cupola update.`,
    ...(config.model ? [`model: ${config.model}`] : []),
    ...(config.compact_window ? [`autoCompactWindow: ${config.compact_window}`] : []),
    "---",
    "",
    `You are Cupola's ${name} worker. ${WORKER_ROLES[name]}`,
    "",
    "The prompt you were given is all you know: follow the skill it names, work only where it says, never ask a person anything mid-run, and end as the skill says.",
    "",
  ].join("\n");
}

/** What the package installs: path in the project → content and owner. */
async function payload(
  engine: { generate: EngineGenerator; language: string } | undefined,
  adr: string | null,
  workers: Workers,
): Promise<PayloadFile[]> {
  const files: PayloadFile[] = [];
  if (engine) files.push(...(await engineFiles(engine.generate, engine.language)));
  for (const skill of (await readdir(pkg("skills"))).sort()) {
    const content = await readFile(pkg(join("skills", skill, "SKILL.md")), "utf8");
    files.push({ path: join(".claude", "skills", skill, "SKILL.md"), owner: "cupola", content });
  }
  for (const name of WORKERS)
    files.push({
      path: join(".claude", "agents", `cupola-${name}.md`),
      owner: "cupola",
      content: workerAgent(name, workers[name]),
    });
  // Decision records are the project's, kept in the hub only.
  if (adr)
    files.push({
      path: join(adr, "TEMPLATE.md"),
      owner: "cupola",
      content: await readFile(pkg("templates/install/adr/TEMPLATE.md"), "utf8"),
    });
  files.push({
    path: "CLAUDE.md",
    owner: "cupola-section",
    content: await readFile(pkg("templates/install/CLAUDE.md"), "utf8"),
  });
  files.push({
    path: join(".kiro", "steering", "principles.md"),
    owner: "project",
    content: await readFile(pkg("templates/install/.kiro/steering/principles.md"), "utf8"),
  });
  return files;
}

/** Whether a path was chosen: named itself, or a directory holding it (`.claude/skills/`). */
function chosen(paths: string[] | undefined, path: string): boolean {
  const p = path.split(sep).join("/");
  return (paths ?? []).some((c) => {
    const d = c.split(sep).join("/").replace(/\/+$/, "");
    return p === d || d === "." || p.startsWith(`${d}/`);
  });
}

/** The marked section of CLAUDE.md, or undefined when there is none. */
function section(text: string): string | undefined {
  const start = text.indexOf(BEGIN);
  const end = text.indexOf(END, start);
  return start < 0 || end < 0 ? undefined : text.slice(start, end + END.length);
}

export async function readManifest(root: string): Promise<Manifest | undefined> {
  const path = join(root, MANIFEST);
  return existsSync(path) ? (JSON.parse(await readFile(path, "utf8")) as Manifest) : undefined;
}

export interface UpdateResult {
  written: string[];
  kept: string[];
  /** Files edited locally that the package also changed: the human chooses with --keep or --take-new. */
  conflicts: string[];
}

/**
 * Installs or updates Cupola's files. A file is overwritten only when it is
 * as Cupola installed it; one edited locally is kept when the package did not
 * change it, and is a conflict when both changed, unless the human chose.
 */
export async function update(
  root: string,
  choice: { keep?: string[]; takeNew?: string[] } = {},
  /** The spec engine to install; without it, the engine's files are left as they are. */
  engine?: { language: string; generate?: EngineGenerator },
  /** The hub's directory of decision records; the ADR template goes only there (none: not the hub). */
  adr: string | null = DEFAULT_PATHS.adr,
  /** How each worker's agent is set up (`workers` in the configuration). */
  workers: Workers = DEFAULT_WORKERS,
): Promise<UpdateResult> {
  const manifest: Manifest = (await readManifest(root)) ?? {
    manifest: 1,
    package: version(),
    method: METHOD,
    files: {},
  };
  const result: UpdateResult = { written: [], kept: [], conflicts: [] };
  const plan: { path: string; text: string; record: Installed }[] = [];

  const files = await payload(
    engine ? { language: engine.language, generate: engine.generate ?? runCcSdd } : undefined,
    adr,
    workers,
  );
  for (const file of files) {
    const full = join(root, file.path);
    const before = manifest.files[file.path];
    const exists = existsSync(full);
    const current = exists ? await readFile(full, "utf8") : undefined;

    if (file.owner === "project") {
      if (!exists)
        plan.push({
          path: file.path,
          text: file.content,
          record: { owner: "project", sha256: sha(file.content) },
        });
      else result.kept.push(file.path);
      continue;
    }

    const mine =
      file.owner === "cupola-section"
        ? current === undefined
          ? undefined
          : section(current)
        : current;
    const upstream =
      file.owner === "cupola-section" ? (section(file.content) ?? file.content) : file.content;
    const record: Installed = {
      owner: file.owner,
      sha256: sha(upstream),
      ...(file.patches?.length ? { patches: file.patches } : {}),
    };
    const write = () => {
      let text = upstream;
      if (file.owner === "cupola-section") {
        text =
          current === undefined
            ? `${upstream}\n`
            : mine === undefined
              ? `${current.trimEnd()}\n\n${upstream}\n`
              : current.replace(mine, upstream);
      }
      plan.push({ path: file.path, text, record });
    };

    if (mine === undefined || mine === upstream) {
      if (mine === undefined) write();
      else manifest.files[file.path] = record;
      if (mine === upstream) result.kept.push(file.path);
      continue;
    }
    // A file the engine wrote itself (installed by hand, before Cupola) is not a local edit.
    const editedLocally =
      before === undefined ? mine !== file.pristine : sha(mine) !== before.sha256;
    if (!editedLocally || chosen(choice.takeNew, file.path)) {
      write();
    } else if (before && before.sha256 === record.sha256) {
      result.kept.push(file.path); // only the local edit: keep it
    } else if (chosen(choice.keep, file.path)) {
      result.kept.push(file.path);
      // The upstream it was kept against, so later updates keep it too; Cupola's patches are not
      // in it.
      const { patches: _applied, ...kept } = record;
      manifest.files[file.path] = kept;
    } else {
      result.conflicts.push(file.path);
    }
  }

  if (result.conflicts.length > 0) return result; // nothing is written until every conflict is chosen
  for (const p of plan) {
    await writeInside(root, p.path, p.text);
    manifest.files[p.path] = p.record;
    result.written.push(p.path);
  }
  manifest.package = version();
  manifest.method = METHOD;
  if (engine)
    manifest.engine = { kind: "cc-sdd", version: CC_SDD_VERSION, language: engine.language };
  await writeInside(root, MANIFEST, `${JSON.stringify(manifest, null, 2)}\n`);
  return result;
}

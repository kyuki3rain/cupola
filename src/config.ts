import { readFile } from "node:fs/promises";
import { join, posix } from "node:path";
import { z } from "zod";
import { ASSOCIATIONS, DEFAULT_ASSOCIATIONS } from "./trust.js";

/** Path of the configuration file, relative to a repository root. */
export const CONFIG_PATH = join(".cupola", "config.json");

const kebab = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const repoSlugPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
/** `owner/name`, where neither part could name a directory other than a clone's own. */
const repoSlug = z
  .string()
  .regex(repoSlugPattern, "must be owner/name")
  .refine(
    (s) => s.split("/").every((p) => p !== "." && p !== ".." && p !== ".git" && !p.startsWith("-")),
    "must be owner/name, neither part being ., .., .git, or starting with -",
  );

const component = z.strictObject({
  name: z
    .string()
    .regex(kebab, "must be kebab-case")
    .refine((n) => n !== "system", "system is the catalog's level of the whole, not a component"),
  repo: repoSlug.optional(),
  path: z
    .string()
    .min(1)
    .refine((p) => !escapesRepository(p), "must be a relative path inside the repository")
    .optional(),
  role: z.string().min(1),
});

/** A code host adapter: GitHub, or plain git, which needs nothing but the repository's origin. */
export const HOST_KINDS = ["github", "git"] as const;
export type HostKind = (typeof HOST_KINDS)[number];
const host = z.strictObject({ kind: z.enum(HOST_KINDS) });

/** What a repository has of its own, apart from the project's: its host, and where it is cloned from. */
const repository = z.strictObject({
  host: host.optional(),
  /** The clone URL, when it is not the hub's with another `owner/name` (another host). */
  url: z.string().min(1).optional(),
});

const board = z.strictObject({
  kind: z.literal("github-projects"),
  owner: z.string().min(1),
  project_number: z.int().positive(),
  field: z.string().min(1),
});

/**
 * Where Cupola keeps its documents, relative to the repository root; each
 * repository has one `.cupola/`, and the catalog holds a directory per
 * component there.
 */
export const DEFAULT_PATHS = {
  epics: ".cupola/epics",
  runbooks: ".cupola/runbooks",
  adr: ".cupola/adr",
  acceptance: ".cupola/acceptance",
  behavior: ".cupola/behavior",
} as const;
export type Paths = { [K in keyof typeof DEFAULT_PATHS]: string };

const insidePath = z
  .string()
  .min(1)
  .refine(
    (p) => !escapesRepository(p) && normalizePath(p) !== ".",
    "must be a relative path inside the repository",
  )
  .transform((p) => normalizePath(p));

/** A glob of test reports, relative to the repository root and never above it. */
const reportGlob = z
  .string()
  .min(1)
  .refine(
    (g) =>
      !g.includes("\\") &&
      !posix.isAbsolute(g) &&
      !/^[A-Za-z]:/.test(g) &&
      !g.split("/").includes(".."),
    "must be a relative glob inside the repository",
  );

const paths = z.strictObject({
  epics: insidePath.default(DEFAULT_PATHS.epics),
  runbooks: insidePath.default(DEFAULT_PATHS.runbooks),
  adr: insidePath.default(DEFAULT_PATHS.adr),
  acceptance: insidePath.default(DEFAULT_PATHS.acceptance),
  behavior: insidePath.default(DEFAULT_PATHS.behavior),
});

/** Whether a time zone name is one this runtime knows (`Asia/Tokyo`, `UTC`). */
function knownTimeZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

export const configSchema = z
  .strictObject({
    version: z.literal(1),
    language: z.string().min(2),
    /** The zone records are dated in (`Asia/Tokyo`); this machine's without one. */
    timezone: z
      .string()
      .refine((zone) => knownTimeZone(zone), {
        message: "is not a time zone name, such as Asia/Tokyo",
      })
      .optional(),
    hub: repoSlug,
    components: z.array(component).min(1),
    /** The code host of every repository that does not name its own in `repositories`. */
    host,
    /** Per repository (`owner/name`): its own host and clone URL. */
    repositories: z.record(repoSlug, repository).default({}),
    tracker: z.strictObject({ kind: z.enum(["github-issues", "files"]) }),
    engine: z.strictObject({ kind: z.literal("cc-sdd") }),
    board: board.optional(),
    review: z.strictObject({
      reviewer: z.string().min(1),
      max_rounds: z.int().positive().default(5),
      confirm_mode: z.boolean().default(false),
    }),
    run: z
      .strictObject({ max_parallel: z.int().positive().default(5) })
      .default({ max_parallel: 5 }),
    verification: z
      .strictObject({ test_reports: z.array(reportGlob).default([]) })
      .default({ test_reports: [] }),
    models: z.strictObject({ subagent: z.string().min(1).optional() }).default({}),
    /** Whose words on the code host and tracker may steer the work (src/trust.ts). */
    trust: z
      .strictObject({
        associations: z.array(z.enum(ASSOCIATIONS)).default([...DEFAULT_ASSOCIATIONS]),
        logins: z.array(z.string().min(1)).default([]),
      })
      .default({ associations: [...DEFAULT_ASSOCIATIONS], logins: [] }),
    paths: paths.default({ ...DEFAULT_PATHS }),
    /**
     * Where the documents of a component in another repository live:
     * in that repository, or all in the hub, the other repositories holding only code.
     */
    documents: z.enum(["repositories", "hub"]).default("repositories"),
  })
  .superRefine((config, ctx) => {
    // Each place holds one kind of document, apart from the others and from Cupola's records.
    const reserved = [".cupola/runs", ".cupola/work", ".cupola/specs", ".kiro", ".claude"];
    const within = (a: string, b: string) => a === b || a.startsWith(`${b}/`);
    const entries = Object.entries(config.paths);
    entries.forEach(([key, p], i) => {
      const clash =
        reserved.find((r) => within(p, r) || within(r, p)) ??
        entries.slice(0, i).find(([, q]) => within(p, q) || within(q, p))?.[0];
      if (clash)
        ctx.addIssue({
          code: "custom",
          path: ["paths", key],
          message: `overlaps ${reserved.includes(clash) ? clash : `paths.${clash}`}: each place holds its own documents`,
        });
    });
    const names = new Set<string>();
    const places = new Set<string>();
    config.components.forEach((c, i) => {
      if (names.has(c.name)) {
        ctx.addIssue({
          code: "custom",
          path: ["components", i, "name"],
          message: `component "${c.name}" is declared twice`,
        });
      }
      names.add(c.name);
      const place = `${c.repo ?? config.hub}:${normalizePath(c.path)}`;
      if (places.has(place)) {
        ctx.addIssue({
          code: "custom",
          path: ["components", i, "path"],
          message: `another component already lives at ${place}`,
        });
      }
      places.add(place);
    });
    const repos = [config.hub, ...config.components.map((c) => c.repo ?? config.hub)].map((r) =>
      r.toLowerCase(),
    );
    for (const slug of Object.keys(config.repositories)) {
      if (!repos.includes(slug.toLowerCase()))
        ctx.addIssue({
          code: "custom",
          path: ["repositories", slug],
          message: "is neither the hub nor a component's repository",
        });
    }
    const hubKind = hostKindOf(config, config.hub);
    if (config.tracker.kind === "github-issues" && hubKind !== "github")
      ctx.addIssue({
        code: "custom",
        path: ["tracker", "kind"],
        message: `github-issues needs the hub on GitHub; its host is ${hubKind}: use files`,
      });
    if (config.board && hubKind !== "github")
      ctx.addIssue({
        code: "custom",
        path: ["board"],
        message: `a GitHub project needs the hub on GitHub; its host is ${hubKind}`,
      });
    const plain = [...new Set(repos)].filter((r) => hostKindOf(config, r) === "git");
    if (plain.length > 0 && config.review.reviewer !== "subagent")
      ctx.addIssue({
        code: "custom",
        path: ["review", "reviewer"],
        message: `${plain.join(", ")} ${plain.length > 1 ? "are" : "is"} on a git host, which has no reviewer to ask: use subagent`,
      });
    if (config.documents !== "hub") return;
    // Code repositories are mounted in the hub's tree by their names: each name is its own place
    // there.
    const hub = config.hub.toLowerCase();
    const mounted = new Map<string, string>();
    const taken = [
      ".cupola",
      ".kiro",
      ".claude",
      ...Object.values(config.paths).map((p) => p.split("/")[0] ?? p),
      ...config.components
        .filter((c) => (c.repo ?? config.hub).toLowerCase() === hub)
        .map((c) => normalizePath(c.path).split("/")[0] ?? "."),
    ];
    config.components.forEach((c, i) => {
      const repo = c.repo ?? config.hub;
      if (repo.toLowerCase() === hub) return;
      const dir = cloneName(repo);
      const other = mounted.get(dir);
      if (other !== undefined && other.toLowerCase() !== repo.toLowerCase())
        ctx.addIssue({
          code: "custom",
          path: ["components", i, "repo"],
          message: `${repo} and ${other} would both be mounted at ${dir}/ in the hub`,
        });
      else if (taken.includes(dir))
        ctx.addIssue({
          code: "custom",
          path: ["components", i, "repo"],
          message: `${repo} would be mounted at ${dir}/ in the hub, which the hub uses already`,
        });
      mounted.set(dir, repo);
    });
  });

export type Config = z.infer<typeof configSchema>;

/**
 * A component with its repository and path resolved against the hub: the
 * repository that keeps its documents, and its path there. With
 * `documents: "hub"`, a component in another repository is kept by the hub, at
 * the path its code is mounted at in the hub's tree (`<clone>/<path>`), and
 * `code` says where that code lives.
 */
export interface ResolvedComponent {
  name: string;
  role: string;
  repo: string;
  path: string;
  code?: CodePlace;
}

/** Where the code of a component kept by the hub lives: another repository, mounted in the hub's tree. */
export interface CodePlace {
  repo: string;
  /** The directory the repository is mounted at, relative to the hub's root: its clone's name. */
  dir: string;
  /** The component's path inside that repository. */
  path: string;
}

export function resolveComponents(config: Config): ResolvedComponent[] {
  return config.components.map((c) => {
    const repo = c.repo ?? config.hub;
    const path = normalizePath(c.path);
    if (config.documents !== "hub" || repo.toLowerCase() === config.hub.toLowerCase()) {
      return { name: c.name, role: c.role, repo, path };
    }
    const dir = cloneName(repo);
    return {
      name: c.name,
      role: c.role,
      repo: config.hub,
      path: path === "." ? dir : `${dir}/${path}`,
      code: { repo, dir, path },
    };
  });
}

/** What `repositories` says of a repository, matched case-insensitively. */
function repositoryOf(
  config: Pick<Config, "repositories">,
  slug: string,
): z.infer<typeof repository> | undefined {
  const key = Object.keys(config.repositories).find((k) => k.toLowerCase() === slug.toLowerCase());
  return key === undefined ? undefined : config.repositories[key];
}

/** The code host of a repository: its own, or the project's. */
export function hostKindOf(config: Pick<Config, "host" | "repositories">, slug: string): HostKind {
  return repositoryOf(config, slug)?.host?.kind ?? config.host.kind;
}

/** The clone URL a repository names for itself, if any. */
export function cloneUrlOf(config: Pick<Config, "repositories">, slug: string): string | undefined {
  return repositoryOf(config, slug)?.url;
}

/** The directory a repository is cloned into under the hub: its last path segment. */
export function cloneName(slug: string): string {
  return slug.split("/")[1] ?? slug;
}

/** Normalizes a component path to a repository-relative POSIX path; the root is ".". */
function normalizePath(path: string | undefined): string {
  const normalized = posix.normalize(path ?? ".").replace(/\/+$/, "");
  return normalized === "" ? "." : normalized;
}

function escapesRepository(path: string): boolean {
  if (path.includes("\\") || posix.isAbsolute(path) || /^[A-Za-z]:/.test(path)) return true;
  const normalized = normalizePath(path);
  return normalized === ".." || normalized.startsWith("../");
}

export class ConfigError extends Error {
  constructor(
    message: string,
    readonly problems: string[] = [],
  ) {
    super(message);
    this.name = "ConfigError";
  }
}

export function parseConfig(raw: string): Config {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (error) {
    throw new ConfigError(`${CONFIG_PATH} is not valid JSON: ${(error as Error).message}`);
  }
  const result = configSchema.safeParse(json);
  if (!result.success) {
    const problems = result.error.issues.map(
      (issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`,
    );
    throw new ConfigError(`${CONFIG_PATH} is invalid`, problems);
  }
  return result.data;
}

/**
 * Loads the configuration from a repository root. A missing file is an error:
 * Cupola never falls back to defaults, to avoid writing to the wrong tracker
 * or repository.
 */
export async function loadConfig(root: string): Promise<Config> {
  let raw: string;
  try {
    raw = await readFile(join(root, CONFIG_PATH), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new ConfigError(`${CONFIG_PATH} not found in ${root}; run \`cupola init\` first`);
    }
    throw error;
  }
  return parseConfig(raw);
}

const pathsCache = new Map<string, Paths>();

/**
 * Where Cupola keeps its documents in the repository at `root`: its
 * configuration's `paths`, or the defaults when it has no configuration. An
 * invalid one is an error, never read as the defaults.
 */
export async function pathsAt(root: string): Promise<Paths> {
  const known = pathsCache.get(root);
  if (known) return known;
  try {
    const { paths } = await loadConfig(root);
    pathsCache.set(root, paths);
    return paths;
  } catch (error) {
    if (
      error instanceof ConfigError &&
      error.problems.length === 0 &&
      /not found/.test(error.message)
    )
      return { ...DEFAULT_PATHS };
    throw error;
  }
}

/** The name of an epic's document inside its folder. */
export const EPIC_FILE = "epic.md";

/** An epic's folder, relative to the hub's root: its document and its cards. */
export function epicDir(paths: Paths, epic: string): string {
  return `${paths.epics}/${epic}`;
}

/** The path of an epic's document, relative to the hub's root. */
export function epicPath(paths: Paths, epic: string): string {
  return `${epicDir(paths, epic)}/${EPIC_FILE}`;
}

/** Where an epic's decision cards are, relative to the hub's root. */
export function epicCardsDir(paths: Paths, epic: string): string {
  return `${epicDir(paths, epic)}/cards`;
}

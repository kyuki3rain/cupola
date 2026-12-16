import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  CONFIG_PATH,
  type Config,
  ConfigError,
  cloneUrlOf,
  hostKindOf,
  loadConfig,
  parseConfig,
  resolveComponents,
} from "../config.js";
import { E2E_PROFILE, parseProfile } from "../e2e.js";
import { CC_SDD_VERSION, ENGINE_LANGUAGE } from "../engine/cc-sdd.js";
import { git, type NetworkLimits, originDefaultBranch } from "../git.js";
import { gh } from "../host/github.js";
import { readManifest } from "../install.js";
import type { Io } from "../io.js";
import { repoRoot } from "../repo.js";
import { version } from "../version.js";
import {
  identifyRepo,
  NotClonedError,
  reposOf,
  slugsOf,
  type Workspace,
  workspace,
} from "../workspace.js";
import { claudeItems, SQUASH_JQ } from "./setup.js";
import { cloneUrl } from "./workspace.js";

/**
 * `cupola doctor [--host]`: validates the configuration and its copies across the repositories,
 * the files Cupola installed, Claude Code's permissions and limits, and the e2e environments;
 * repositories still to be set up are listed as pending.
 */

/** The oldest git whose behavior Cupola relies on (`rev-parse --path-format`, worktrees, `merge-base --is-ancestor`). */
const MIN_GIT = [2, 31] as const;

/** Whether the installed git is one Cupola can work with. */
export async function gitWarnings(root: string): Promise<string[]> {
  let text: string;
  try {
    text = await git(root, ["--version"]);
  } catch {
    return ["git cannot be run: Cupola needs git on the PATH"];
  }
  const m = /(\d+)\.(\d+)/.exec(text);
  if (!m) return [];
  const [major, minor] = [Number(m[1]), Number(m[2])];
  if (major < MIN_GIT[0] || (major === MIN_GIT[0] && minor < MIN_GIT[1]))
    return [`${text}: Cupola needs git ${MIN_GIT.join(".")} or newer; upgrade git`];
  return [];
}

/** Cupola's own files that the repository's ignore rules would keep out of commits. */
async function ignoredFiles(root: string, config: Config): Promise<string[]> {
  const out: string[] = [];
  const files = [CONFIG_PATH.replaceAll("\\", "/"), ".cupola/manifest.json"];
  // A directory is probed by a document in it: `.cupola/*` with only `!.cupola/config.json`
  // ignores them.
  // Epics, runbooks, ADRs, and acceptance checks are the hub's; outside it, the epics are a copy
  // kept out of git.
  const slug = await identifyRepo(root, config).catch(() => undefined);
  const hub = !slug || slug.toLowerCase() === config.hub.toLowerCase();
  const { behavior, ...hubOnly } = config.paths;
  for (const dir of [behavior, ...(hub ? Object.values(hubOnly) : [])]) {
    const ignored = await git(root, ["check-ignore", "-q", "--no-index", `${dir}/x.md`]).then(
      () => true,
      () => false,
    );
    if (ignored)
      out.push(
        `${dir}/ is ignored by .gitignore: add \`!${dir}/\` so its documents can be committed`,
      );
  }
  for (const path of files) {
    // Exit 0: ignored and not tracked. A tracked file is never reported.
    const ignored = await git(root, ["check-ignore", "-q", path]).then(
      () => true,
      () => false,
    );
    if (ignored)
      out.push(`${path} is ignored by .gitignore: add \`!${path}\` so it can be committed`);
  }
  return out;
}

/**
 * A diagnosis reports a remote that does not answer rather than waiting it out:
 * a short limit and no retry, unlike the calls a run makes.
 */
const DOCTOR_NETWORK: NetworkLimits = { timeoutMs: 15_000, retry: false };

export async function doctor(io: Io, json: boolean, host = false): Promise<number> {
  try {
    const root = await repoRoot(io.cwd);
    const config = await loadConfig(root);
    const components = resolveComponents(config);
    const warnings =
      config.verification.test_reports.length === 0
        ? [
            'verification.test_reports is empty: `cupola trace` finds tagged tests but shows no results; list where the test run writes JUnit XML (`node --test --test-reporter=junit --test-reporter-destination=reports/junit.xml`, vitest\'s `--reporter=junit`), e.g. ["reports/*.xml"]',
          ]
        : [];
    warnings.push(...(await gitWarnings(root)));
    warnings.push(...(await engineWarnings(inTree(root), ENGINE_LANGUAGE)));
    if (!existsSync(join(root, ".kiro", "steering", "operations.md"))) {
      warnings.push(
        "no .kiro/steering/operations.md: compatibility, exposure, and unacceptable failures fall back to the safe side",
      );
    }
    const across = await acrossRepositories(io, config);
    warnings.push(...across.warnings);
    warnings.push(...(await e2eWarnings(root, config, across.checkouts, across.here)));
    warnings.push(...(await driftWarnings(root)));
    const judge = config.workers.judge.model;
    if (judge === config.workers.builder.model)
      warnings.push(
        `workers.judge and workers.builder run on the same model (${judge ?? "the session's"}): a review then shares the blind spots of the code it reviews; give one of them another model`,
      );
    const claude = await claudeItems(root, {
      home: io.env?.HOME ?? homedir(),
      env: io.env ?? {},
    });
    for (const i of claude) if (i.state === "manual") warnings.push(i.detail);
    const claudeTodo = claude.filter((i) => i.state === "todo");
    // The deny and ask rules are many: counted, not listed.
    const lacking = [
      ...claudeTodo
        .filter((i) => /^(permission|limit) /.test(i.id))
        .map((i) => i.id.replace(/^(permission|limit) /, "")),
      ...(["deny", "ask"] as const).flatMap((list) => {
        const n = claudeTodo.filter((i) => i.id.startsWith(`${list} `)).length;
        return n > 0 ? [`${n} permissions.${list} rule${n > 1 ? "s" : ""}`] : [];
      }),
    ];
    if (lacking.length > 0)
      warnings.push(`Claude Code lacks ${lacking.join(", ")}: \`cupola setup claude\``);
    if (host) warnings.push(...(await hostWarnings(root, config)));
    across.problems.push(...(await ignoredFiles(root, config)));
    // `checkout` is where a component's documents are; `code.checkout`, where its code is when
    // that is another repository mounted in the hub's tree. The code comes first, so that the
    // hub's `repo` beside it reads as where the documents are.
    const listed = components.map(({ code, name, role, ...c }) => ({
      name,
      role,
      ...(code ? { code: { ...code, checkout: across.checkouts.get(code.repo) } } : {}),
      ...c,
      checkout: across.checkouts.get(c.repo),
    }));
    // Repositories not set up yet are not problems: the setup goes on, and doctor is ok once it is done.
    const ok = across.problems.length === 0 && across.pending.length === 0;
    if (json) {
      io.out(
        JSON.stringify({
          ok,
          problems: across.problems,
          pending: across.pending,
          warnings,
          components: listed,
          paths: config.paths,
        }),
      );
    } else {
      io.out(
        ok
          ? "Configuration is valid."
          : across.problems.length > 0
            ? "Configuration has problems:"
            : "Configuration is valid; repositories still to set up:",
      );
      for (const p of across.problems) io.out(`problem: ${p}`);
      for (const p of across.pending) io.out(`pending: ${p}`);
      const where = (repo: string, path: string, checkout: string | undefined) =>
        `${repo} ${path}${checkout ? ` (${checkout})` : ""}`;
      for (const c of listed)
        io.out(
          c.code
            ? `  ${c.name}: code ${where(c.code.repo, c.code.path, c.code.checkout)}; documents in ${where(c.repo, c.path, c.checkout)} — ${c.role}`
            : `  ${c.name}: ${where(c.repo, c.path, c.checkout)} — ${c.role}`,
        );
      io.out(
        `  paths: ${Object.entries(config.paths)
          .map(([k, v]) => `${k} ${v}`)
          .join(", ")}`,
      );
      for (const w of warnings) io.out(`warning: ${w}`);
    }
    return ok ? 0 : 1;
  } catch (error) {
    const problems = error instanceof ConfigError ? error.problems : [];
    const message = error instanceof Error ? error.message : String(error);
    if (json) {
      io.out(JSON.stringify({ ok: false, error: message, problems }));
    } else {
      io.err(message);
      for (const p of problems) io.err(`  ${p}`);
    }
    return 1;
  }
}

/**
 * Managed files edited here: `cupola update` keeps them, and
 * reports a conflict once Cupola changes them too. A missing one is put back.
 */
async function driftWarnings(root: string): Promise<string[]> {
  const manifest = await readManifest(root);
  if (!manifest) return [];
  const out: string[] = [];
  if (manifest.package !== version() && manifest.package !== "0.0.0" && version() !== "0.0.0")
    out.push(
      `installed by Cupola ${manifest.package}; this CLI is ${version()}: \`cupola update\``,
    );
  for (const [path, file] of Object.entries(manifest.files)) {
    if (file.owner !== "cupola" && file.owner !== "engine-patched") continue;
    const full = join(root, path);
    if (!existsSync(full)) {
      out.push(`${path} is missing: \`cupola update\` installs it again`);
      continue;
    }
    const sha = createHash("sha256").update(readFileSync(full, "utf8")).digest("hex");
    if (sha !== file.sha256)
      out.push(
        `${path} was edited here: \`cupola update\` keeps it, and asks once Cupola changes it too (--keep or --take-new)`,
      );
  }
  return out;
}

/** The code host (`doctor --host`): authentication, and squash merges on every repository. */
function derivedUrl(hubUrl: string, slug: string): string | undefined {
  try {
    return hubUrl ? cloneUrl(hubUrl, slug) : undefined;
  } catch {
    return undefined;
  }
}

async function hostWarnings(root: string, config: Config): Promise<string[]> {
  // Every repository a change is merged into, code included.
  const all = reposOf(config);
  const plain = all.filter((slug) => hostKindOf(config, slug) === "git");
  const slugs = all.filter((slug) => !plain.includes(slug));
  const out: string[] = [];
  // A git host is reached through origin; its URL is the one it names, or the hub's with its name.
  const hubUrl = await git(root, ["remote", "get-url", "origin"]).catch(() => "");
  for (const slug of plain) {
    const url = cloneUrlOf(config, slug) ?? derivedUrl(hubUrl, slug);
    if (!url) {
      out.push(`${slug}: no clone URL; name it in repositories.${slug}.url`);
      continue;
    }
    try {
      await git(root, ["ls-remote", "--heads", url], { timeoutMs: 30_000 });
    } catch {
      out.push(`${slug}: ${url} cannot be reached (git's credentials for it)`);
    }
  }
  if (slugs.length === 0) return out;
  try {
    await gh(root, ["auth", "status"]);
  } catch {
    return [...out, "the code host is not authenticated: `gh auth login`"];
  }
  const squashes = await Promise.all(
    slugs.map((slug) =>
      gh(root, ["api", `repos/${slug}`, "--jq", SQUASH_JQ]).catch(() => undefined),
    ),
  );
  return [
    ...out,
    ...slugs.flatMap((slug, i) => {
      const squash = squashes[i];
      if (squash === undefined) return [`${slug}: its settings could not be read`];
      if (squash !== "true")
        return [`${slug} does not squash merges titled by the change: \`cupola setup host\``];
      return [];
    }),
  ];
}

/**
 * Components no e2e environment runs: their work is verified only
 * by tests that run without the platform. Said here so that it is a choice, not
 * a silent fallback. Each repository's profile is read where its configuration
 * is: this one's here, the others' on origin's default branch.
 */
async function e2eWarnings(
  root: string,
  config: Config,
  checkouts: Map<string, string>,
  here: string | undefined,
): Promise<string[]> {
  const run = new Set<string>();
  const profiles = await Promise.all(
    slugsOf(config).map(async (slug) => {
      const main = checkouts.get(slug);
      if (slug === here) {
        const path = join(root, E2E_PROFILE);
        return existsSync(path) ? readFileSync(path, "utf8") : undefined;
      }
      if (main === undefined) return undefined;
      const branch = (await originDefaultBranch(main, DOCTOR_NETWORK)) ?? "main";
      return git(main, ["show", `origin/${branch}:${E2E_PROFILE}`]).catch(() => undefined);
    }),
  );
  for (const raw of profiles) {
    if (raw === undefined) continue;
    for (const e of parseProfile(raw).environments) {
      run.add(e.component);
      for (const c of e.covers) run.add(c);
    }
  }
  return resolveComponents(config)
    .filter((c) => !run.has(c.name))
    .map(
      (c) =>
        `no e2e environment runs ${c.name}: its work is verified only by tests that run without the platform, and a requirement verified \`e2e\` blocks; \`cupola-e2e-setup ${c.name}\` builds one`,
    );
}

/**
 * With several repositories: every repository is cloned under
 * the hub, and its copy of the configuration on origin's default branch is the
 * hub's. A copy that differs is a problem: it would route work elsewhere. A
 * repository not cloned yet, or with no copy on its default branch yet, is
 * pending: the setup is not done, nothing is wrong.
 */
async function acrossRepositories(
  io: Io,
  config: Config,
): Promise<{
  problems: string[];
  pending: string[];
  warnings: string[];
  checkouts: Map<string, string>;
  here: string | undefined;
}> {
  const problems: string[] = [];
  const pending: string[] = [];
  const warnings: string[] = [];
  const checkouts = new Map<string, string>();
  const slugs = slugsOf(config);
  if (slugs.length === 1) {
    checkouts.set(config.hub, ".");
    if (reposOf(config).length > 1)
      await codeRepositories(io, problems, pending, warnings, checkouts);
    return { problems, pending, warnings, checkouts, here: config.hub };
  }
  let ws: Workspace;
  try {
    ws = await workspace(io);
  } catch (error) {
    problems.push((error as Error).message);
    return { problems, pending, warnings, checkouts, here: undefined };
  }
  const want = canonicalJson(config);
  // Each repository is checked at once; the results are gathered in the configuration's order.
  const results = await Promise.all(
    slugs.map(async (slug) => {
      const r = {
        problems: [] as string[],
        pending: [] as string[],
        warnings: [] as string[],
        main: undefined as string | undefined,
      };
      let main: string;
      try {
        main = ws.checkout(slug).main;
      } catch (error) {
        (error instanceof NotClonedError ? r.pending : r.problems).push((error as Error).message);
        return r;
      }
      // Absolute: skills run `git -C <checkout>` from any worktree.
      r.main = main;
      const branch = (await originDefaultBranch(main, DOCTOR_NETWORK)) ?? "main";
      // Compared as on origin now: clones are never pulled, so their tracking refs may be old.
      try {
        await git(
          main,
          ["fetch", "--quiet", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`],
          DOCTOR_NETWORK,
        );
      } catch {
        r.warnings.push(
          `${slug}: origin could not be fetched; its configuration is compared as last fetched`,
        );
      }
      let raw: string | undefined;
      try {
        raw = await git(main, ["show", `origin/${branch}:${CONFIG_PATH.replaceAll("\\", "/")}`]);
      } catch {
        raw = undefined;
      }
      if (raw === undefined) {
        r.pending.push(
          slug === config.hub
            ? `${slug} has no ${CONFIG_PATH} on origin's ${branch} yet: merge the setup there`
            : `${slug} has no ${CONFIG_PATH} on origin's ${branch} yet: install Cupola there with the hub's configuration (\`cupola init --config-file ${join(ws.hub.main, CONFIG_PATH)}\` in a worktree of it) and merge it`,
        );
        return r;
      }
      let theirs: string;
      try {
        theirs = canonicalJson(parseConfig(raw));
      } catch {
        r.problems.push(`${slug}'s ${CONFIG_PATH} is invalid: copy the hub's there`);
        return r;
      }
      if (theirs !== want)
        r.problems.push(`${slug}'s ${CONFIG_PATH} differs from this one: make the copies the same`);
      if (slug !== ws.here.slug) {
        // As on origin's default branch, like the configuration: the clone may be on any branch.
        const onOrigin = (path: string) =>
          git(main, ["show", `origin/${branch}:${path}`]).catch(() => undefined);
        for (const w of await engineWarnings(onOrigin, ENGINE_LANGUAGE))
          r.warnings.push(`${slug}: ${w}`);
      }
      return r;
    }),
  );
  slugs.forEach((slug, i) => {
    const r = results[i];
    if (!r) return;
    if (r.main !== undefined) checkouts.set(slug, r.main);
    problems.push(...r.problems);
    pending.push(...r.pending);
    warnings.push(...r.warnings);
  });
  return { problems, pending, warnings, checkouts, here: ws.here.slug };
}

/**
 * With every document in the hub: each repository that holds only
 * code is cloned under the hub. Cupola's files on its default branch are
 * reported: nothing of Cupola's belongs there, and its work never reads them.
 */
async function codeRepositories(
  io: Io,
  problems: string[],
  pending: string[],
  warnings: string[],
  checkouts: Map<string, string>,
): Promise<void> {
  let ws: Workspace;
  try {
    ws = await workspace(io);
  } catch (error) {
    problems.push((error as Error).message);
    return;
  }
  for (const slug of ws.repos.filter((r) => !ws.slugs.includes(r))) {
    let main: string;
    try {
      main = ws.checkout(slug).main;
    } catch (error) {
      (error instanceof NotClonedError ? pending : problems).push((error as Error).message);
      continue;
    }
    checkouts.set(slug, main);
    const branch = (await originDefaultBranch(main, DOCTOR_NETWORK)) ?? "main";
    // As on origin now: clones are never pulled, so their tracking refs may be old.
    try {
      await git(
        main,
        ["fetch", "--quiet", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`],
        DOCTOR_NETWORK,
      );
    } catch {
      warnings.push(`${slug}: origin could not be fetched; it is checked as last fetched`);
    }
    const has = await git(main, ["ls-tree", "--name-only", `origin/${branch}`, ".cupola", ".kiro"])
      .then((out) => out.split("\n").filter(Boolean))
      .catch(() => [] as string[]);
    if (has.length > 0) {
      warnings.push(
        `${slug} has ${has.join(" and ")} on origin's ${branch}: with documents in the hub, nothing of Cupola's belongs there, and Cupola does not read it`,
      );
    }
  }
}

/** JSON with sorted keys, so two copies compare by content. */
function canonicalJson(value: unknown): string {
  const sort = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(sort)
      : v && typeof v === "object"
        ? Object.fromEntries(
            Object.keys(v as object)
              .sort()
              .map((k) => [k, sort((v as Record<string, unknown>)[k])]),
          )
        : v;
  return JSON.stringify(sort(value));
}

/** The spec engine as installed against what this package pins. */
/** A file of a checkout by its repository-relative POSIX path, or undefined when there is none. */
type ReadFile = (path: string) => Promise<string | undefined>;

const inTree =
  (root: string): ReadFile =>
  async (path) => {
    const full = join(root, ...path.split("/"));
    return existsSync(full) ? readFileSync(full, "utf8") : undefined;
  };

async function engineWarnings(read: ReadFile, language: string): Promise<string[]> {
  const manifest = await read(".cupola/manifest.json");
  let engine: { version: string; language: string } | undefined;
  try {
    engine = manifest === undefined ? undefined : JSON.parse(manifest).engine;
  } catch {
    engine = undefined;
  }
  const want = `cc-sdd ${CC_SDD_VERSION} (${language})`;
  if (!engine) return [`the spec engine is not installed: \`cupola update\` installs ${want}`];
  if (engine.version !== CC_SDD_VERSION || engine.language !== language) {
    return [
      `the spec engine is cc-sdd ${engine.version} (${engine.language}); \`cupola update\` installs ${want}`,
    ];
  }
  const impl = await read(".claude/skills/kiro-impl/SKILL.md");
  if (impl === undefined) return ["kiro-impl is missing: `cupola update` installs it again"];
  if (!impl.includes("disable-model-invocation: false")) {
    return [
      "kiro-impl cannot be invoked by Cupola's skills: it lacks Cupola's patch (`cupola update --take-new` it)",
    ];
  }
  return [];
}

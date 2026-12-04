import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { hostKindOf, loadConfig } from "../config.js";
import { originDefaultBranch } from "../git.js";
import { gh } from "../host/github.js";
import type { Io } from "../io.js";
import { repoRoot } from "../repo.js";
import { writeInside } from "../safe-write.js";
import { reposOf } from "../workspace.js";

/**
 * `cupola setup claude|host [--apply]`: what the
 * project's tools need for Cupola's runs, each item `ok`, `todo` (Cupola can
 * make it, with `--apply`), or `manual` (a human does it; the detail says how).
 * Without `--apply` nothing changes: the human chooses item by item in the
 * `cupola-init` dialogue.
 */
export interface SetupItem {
  id: string;
  state: "ok" | "todo" | "manual" | "applied";
  detail: string;
}

export interface SetupOptions {
  json: boolean;
  apply: boolean;
  /** `claude`: the settings file written: `project` (committed), `local` (this checkout), or `user`. */
  scope?: string | undefined;
  /** `claude`: the CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS wanted, instead of 100. */
  subagents?: string | undefined;
}

export async function setup(io: Io, what: string, opts: SetupOptions): Promise<number> {
  const root = await repoRoot(io.cwd);
  let items: SetupItem[];
  if (what === "claude") items = await claude(root, opts, io);
  else if (what === "host") items = await host(root, opts.apply);
  else throw new Error(`cupola setup ${what}: expected claude or host`);
  if (opts.json) io.out(JSON.stringify({ setup: what, items }));
  else for (const i of items) io.out(`${i.state}: ${i.id} — ${i.detail}`);
  return 0;
}

/** The CLI and git run without a prompt each time; the project's own commands are explained, not set. */
export const CLAUDE_ALLOW = ["Bash(npx @kyuki3rain/cupola *)", "Bash(cupola *)", "Bash(git *)"];

/**
 * A guard against mistakes, not a security boundary: what `Bash(git *)` would
 * otherwise let a run do that only a human does — run a program through
 * git's configuration (`-c core.sshCommand=…`, `-c alias.x='!…'`, `git
 * config`), change where the repository pushes, push to a URL, force a push,
 * or push to the default branch (humans merge). Claude Code's `*` patterns
 * cannot hold against a run set on getting around them (`--git-dir`, `env
 * git`, `sh -c`, a push without a refspec all pass); the guards are the
 * default branch requiring a pull request (`cupola setup host`) and text from
 * the tracker, the code host, or fetched pages read as data, never as
 * instructions. Each rule is written for `git …` and `git -C <dir> …`, the two
 * ways the skills call git; no skill tells an agent to run any of them, and
 * the CLI runs git itself, outside Claude Code's permissions. A rule that
 * also matches an ordinary command only returns a denial the run can work
 * around (a commit message reworded), but such matches are kept rare.
 */
/** A push to one of these branches, by name, `:<branch>`, or `refs/heads/<branch>`. */
function pushTo(branches: string[]): string[] {
  return [
    ...branches.flatMap((b) => [`push * ${b}`, `push * ${b} *`]),
    ...branches.flatMap((b) => [`push *:${b}`, `push *:${b} *`]),
    ...branches.flatMap((b) => [`push *refs/heads/${b}`, `push *refs/heads/${b} *`]),
  ];
}
// `main` and `master` always: the default branch of a repository whose origin cannot be read.
const PUSH_TO_DEFAULT = pushTo(["main", "master"]);
const GIT_DENIED = [
  "--config-env*",
  "remote add*",
  "remote set-url*",
  "push --force*",
  "push -f*",
  "push * --force*",
  "push * -f*",
  "push * +*",
  "push --mirror*",
  "push * --mirror*",
  ...PUSH_TO_DEFAULT,
  "push http*",
  "push * http*",
  "push git@*",
  "push * git@*",
  "push ssh:*",
  "push * ssh:*",
];
// After `-C <dir>`, `*` can reach into a commit message, so `-c` takes a `key=value` (not
// `commit -c <commit>`), and `config` names the sections whose keys run a program or move a
// push (core.editor, core.pager, core.fsmonitor, core.hooksPath, core.sshCommand,
// credential.helper, gpg.program, diff.external, diff.<driver>.textconv, filter.<driver>.clean,
// merge.<driver>.driver, sequence.editor, ssh.variant, remote.<name>.uploadpack, url.<base>,
// include.path, …) rather than every `config` in a message.
const GIT_C_CONFIG = [
  "-c *=*",
  "config --*",
  "config set *",
  ...[
    "alias",
    "core",
    "credential",
    "diff",
    "difftool",
    "filter",
    "gpg",
    "http",
    "include",
    "includeIf",
    "interactive",
    "merge",
    "mergetool",
    "pager",
    "protocol",
    "receive",
    "remote",
    "sequence",
    "ssh",
    "uploadpack",
    "url",
  ].map((section) => `config ${section}.*`),
];
/**
 * The deny rules, for a repository whose default branch is `defaultBranch`: pushes to it are
 * denied as pushes to `main` and `master` are, in the same forms.
 */
export function claudeDeny(defaultBranch?: string): string[] {
  const extra =
    defaultBranch && !["main", "master"].includes(defaultBranch) ? pushTo([defaultBranch]) : [];
  const denied = [...GIT_DENIED, ...extra];
  return [
    ...["-c *", "config *", ...denied].map((r) => `Bash(git ${r})`),
    ...[...GIT_C_CONFIG, ...denied].map((r) => `Bash(git -C * ${r})`),
  ];
}
export const CLAUDE_DENY = claudeDeny();

/**
 * The CLI's operations that only a human decides, prompted each time: closing a case (resolution), and
 * merging a change on a git host (acceptance, release). Only
 * what no execution skill runs: `cupola change close` (a dropped spec, in `cupola-epic-run`) and
 * `cupola epic abort` (`cupola-abort`, on a human's instruction) run without a prompt.
 */
export const CLAUDE_ASK = ["work close", "change merge"].flatMap((c) => [
  `Bash(cupola ${c}*)`,
  `Bash(npx @kyuki3rain/cupola ${c}*)`,
]);

const LISTS = [
  { key: "allow", prefix: "permission", rules: CLAUDE_ALLOW, have: "allowed" },
  { key: "deny", prefix: "deny", rules: CLAUDE_DENY, have: "denied" },
  { key: "ask", prefix: "ask", rules: CLAUDE_ASK, have: "asked each time" },
] as const;

/** The lists, with pushes to the repository's default branch denied too. */
function listsFor(defaultBranch: string | undefined) {
  return LISTS.map((l) => (l.key === "deny" ? { ...l, rules: claudeDeny(defaultBranch) } : l));
}

type Rules = { allow?: string[]; deny?: string[]; ask?: string[] };
type Settings = { permissions?: Rules; env?: Record<string, string> };

/** What a run needs of Claude Code's limits; the default is in parentheses. */
export const CLAUDE_LIMITS = [
  { key: "CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH", want: 3, absent: 3 },
  { key: "CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS", want: 100, absent: 20 },
] as const;

function settingsFiles(root: string, home: string): { scope: string; file: string }[] {
  return [
    { scope: "project", file: join(root, ".claude", "settings.json") },
    { scope: "local", file: join(root, ".claude", "settings.local.json") },
    { scope: "user", file: join(home, ".claude", "settings.json") },
  ];
}

/** A settings file, or `invalid` when it is not a JSON object Cupola can add to: never written over. */
async function readSettings(file: string): Promise<Settings | "invalid"> {
  if (!existsSync(file)) return {};
  let value: unknown;
  try {
    value = JSON.parse(await readFile(file, "utf8"));
  } catch {
    return "invalid";
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return "invalid";
  const s = value as Settings;
  if (s.permissions !== undefined && (typeof s.permissions !== "object" || s.permissions === null))
    return "invalid";
  for (const { key } of LISTS)
    if (s.permissions?.[key] !== undefined && !Array.isArray(s.permissions[key])) return "invalid";
  if (s.env !== undefined && (typeof s.env !== "object" || s.env === null || Array.isArray(s.env)))
    return "invalid";
  return s;
}

/**
 * What Claude Code has of Cupola's needs, read across the project's, the
 * local, and the user's settings and the environment (they merge): the
 * permissions for the CLI and git, and the subagent limits.
 */
export async function claudeItems(
  root: string,
  opts: {
    home: string;
    env: NodeJS.ProcessEnv;
    subagents?: number | undefined;
    target?: string;
    /** origin's default branch; read from origin when not given. */
    defaultBranch?: string | undefined;
  },
): Promise<SetupItem[]> {
  const defaultBranch =
    "defaultBranch" in opts
      ? opts.defaultBranch
      : await originDefaultBranch(root, { timeoutMs: 15_000, retry: false });
  const lists = listsFor(defaultBranch);
  const files = settingsFiles(root, opts.home);
  const read = await Promise.all(files.map((f) => readSettings(f.file)));
  const all = read.filter((s): s is Settings => s !== "invalid");
  const invalid: SetupItem[] = files
    .filter((_, i) => read[i] === "invalid")
    .map((f) => ({
      id: `settings ${f.scope}`,
      state: "manual",
      detail: `${f.file} is not a JSON object with arrays permissions.allow, deny, and ask and an object env: Cupola neither reads nor writes it until it is fixed`,
    }));
  // Claude Code's precedence for a value: the local file, then the project's, then the user's.
  const byPrecedence = ["local", "project", "user"].flatMap((scope) => {
    const s = read[files.findIndex((f) => f.scope === scope)];
    return s && s !== "invalid" ? [s] : [];
  });
  const where = opts.target ?? ".claude/settings.json";
  const items: SetupItem[] = lists.flatMap((list) => {
    const set = new Set(all.flatMap((s) => s.permissions?.[list.key] ?? []));
    return list.rules.map(
      (rule): SetupItem => ({
        id: `${list.prefix} ${rule}`,
        state: set.has(rule) ? "ok" : "todo",
        detail: set.has(rule) ? list.have : `add to permissions.${list.key} in ${where}`,
      }),
    );
  });
  for (const limit of CLAUDE_LIMITS) {
    const want =
      limit.key === "CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS"
        ? (opts.subagents ?? limit.want)
        : limit.want;
    const raw =
      opts.env[limit.key] ??
      byPrecedence.map((s) => s.env?.[limit.key]).find((v) => v !== undefined);
    const have = raw === undefined ? limit.absent : Number(raw);
    if (Number.isNaN(have)) {
      items.push({
        id: `limit ${limit.key}`,
        state: "manual",
        detail: `${limit.key} is "${raw}", not a number: set it to ${want} or more`,
      });
      continue;
    }
    items.push({
      id: `limit ${limit.key}`,
      state: have >= want ? "ok" : "todo",
      detail:
        have >= want
          ? `${have}${raw === undefined ? " (Claude Code's default)" : ""}`
          : `${have}${raw === undefined ? " (Claude Code's default)" : ""}, below ${want}: set env ${limit.key}=${want} in ${where}`,
    });
  }
  return [...invalid, ...items];
}

async function claude(root: string, opts: SetupOptions, io: Io): Promise<SetupItem[]> {
  const scope = opts.scope ?? "project";
  const home = io.env?.HOME ?? homedir();
  const target = settingsFiles(root, home).find((f) => f.scope === scope);
  if (!target)
    throw new Error(
      "--scope is project (.claude/settings.json), local (.claude/settings.local.json), or user (~/.claude/settings.json)",
    );
  let subagents: number | undefined;
  if (opts.subagents !== undefined) {
    subagents = Number(opts.subagents);
    if (!Number.isInteger(subagents) || subagents < 1)
      throw new Error("--subagents takes a positive number");
  }
  const shown = target.scope === "user" ? "~/.claude/settings.json" : rel(root, target.file);
  const items = await claudeItems(root, {
    home,
    env: io.env ?? {},
    subagents,
    target: shown,
  });
  items.push({
    id: "permissions of the project's own commands",
    state: "manual",
    detail:
      "tests, builds, and deploys are allowed by the human, command by command, when a run first needs them",
  });
  if (!opts.apply || !items.some((i) => i.state === "todo")) return items;
  const settings = await readSettings(target.file);
  if (settings === "invalid")
    throw new Error(
      `${target.file} is not valid settings JSON; fix it, and run this again (nothing was written)`,
    );
  const env = { ...settings.env };
  for (const i of items) {
    if (i.state !== "todo" || !i.id.startsWith("limit ")) continue;
    const key = i.id.slice("limit ".length);
    const limit = CLAUDE_LIMITS.find((l) => l.key === key);
    if (limit)
      env[key] = String(
        key === "CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS" ? (subagents ?? limit.want) : limit.want,
      );
  }
  const permissions: Rules = { ...settings.permissions };
  for (const list of LISTS) {
    const rules = items
      .filter((i) => i.state === "todo" && i.id.startsWith(`${list.prefix} `))
      .map((i) => i.id.slice(list.prefix.length + 1));
    if (rules.length === 0) continue;
    const have = settings.permissions?.[list.key] ?? [];
    permissions[list.key] = [...have, ...rules.filter((r) => !have.includes(r))];
  }
  const next = {
    ...settings,
    ...(Object.keys(permissions).length > 0 ? { permissions } : {}),
    ...(Object.keys(env).length > 0 ? { env } : {}),
  };
  const text = `${JSON.stringify(next, null, 2)}\n`;
  if (target.scope === "user") {
    await mkdir(dirname(target.file), { recursive: true });
    await writeFile(target.file, text);
  } else {
    // The project's own settings are in the repository: no link there leads the write out of it.
    await writeInside(root, target.file, text);
  }
  return items.map((i) => (i.state === "todo" ? { ...i, state: "applied" } : i));
}

function rel(root: string, file: string): string {
  return file.slice(root.length + 1).replaceAll("\\", "/");
}

/** Squash merges allowed, the commit titled by the change's title. */
export const SQUASH_JQ = '.allow_squash_merge and .squash_merge_commit_title == "PR_TITLE"';

/** Squash merges on every repository: one commit per change on `main`. */
async function host(root: string, apply: boolean): Promise<SetupItem[]> {
  const config = await loadConfig(root);
  const items: SetupItem[] = [];
  const onGithub = reposOf(config).filter((slug) => hostKindOf(config, slug) === "github");
  for (const slug of reposOf(config).filter((s) => !onGithub.includes(s))) {
    // A git host has no settings to read: people merge through Cupola, one commit per change.
    items.push({
      id: `squash merge ${slug}`,
      state: "ok",
      detail: "a git host: people merge with `cupola change merge`, one commit per change",
    });
    items.push({
      id: `pull requests required ${slug}`,
      state: "manual",
      detail:
        "a git host: let only the people who merge push to its default branch, on the git server",
    });
  }
  for (const slug of onGithub) {
    let squash: boolean | undefined;
    try {
      squash = (await gh(root, ["api", `repos/${slug}`, "--jq", SQUASH_JQ])) === "true";
    } catch (error) {
      items.push({
        id: `squash merge ${slug}`,
        state: "manual",
        detail: `could not read the repository's settings (${(error as Error).message.split("\n")[0]}); in its Settings → General → Pull Requests, allow squash merging`,
      });
      continue;
    }
    if (squash) {
      items.push({ id: `squash merge ${slug}`, state: "ok", detail: "allowed" });
      continue;
    }
    if (!apply) {
      items.push({
        id: `squash merge ${slug}`,
        state: "todo",
        detail: "squash merging, titled by the change, is not set",
      });
      continue;
    }
    try {
      await gh(root, [
        "api",
        "-X",
        "PATCH",
        `repos/${slug}`,
        "-F",
        "allow_squash_merge=true",
        "-f",
        "squash_merge_commit_title=PR_TITLE",
        "-f",
        "squash_merge_commit_message=PR_BODY",
      ]);
      items.push({
        id: `squash merge ${slug}`,
        state: "applied",
        detail: "squash merging allowed, titled by the change",
      });
    } catch (error) {
      items.push({
        id: `squash merge ${slug}`,
        state: "manual",
        detail: `could not change it (${(error as Error).message.split("\n")[0]}); an admin allows squash merging in Settings → General → Pull Requests`,
      });
    }
  }
  for (const slug of onGithub) items.push(await pullRequestRequired(root, slug));
  return items;
}

/**
 * Whether the default branch takes changes only through a pull request — a ruleset or a branch
 * protection rule — so that nothing reaches `main` but what a human merges. Only reported: an
 * admin sets it, as the project's rules for it are its own.
 */
async function pullRequestRequired(root: string, slug: string): Promise<SetupItem> {
  const id = `pull requests required ${slug}`;
  let branch: string;
  try {
    branch = await gh(root, ["api", `repos/${slug}`, "--jq", ".default_branch"]);
  } catch (error) {
    return {
      id,
      state: "manual",
      detail: `could not read the repository (${(error as Error).message.split("\n")[0]}); require a pull request before merging into the default branch`,
    };
  }
  const branchPath = `repos/${slug}/branches/${encodeURIComponent(branch)}`;
  const byRules = await gh(root, [
    "api",
    `repos/${slug}/rules/branches/${encodeURIComponent(branch)}`,
    "--jq",
    'any(.[]; .type == "pull_request")',
  ]).catch(() => "false");
  // Branch protection is read only by admins; a failure is a branch not known to be protected.
  const required =
    byRules === "true" ||
    (await gh(root, ["api", `${branchPath}/protection/required_pull_request_reviews`])
      .then(() => true)
      .catch(() => false));
  if (required)
    return { id, state: "ok", detail: `${branch} takes changes only through a pull request` };
  return {
    id,
    state: "manual",
    detail: `${branch} is not known to require a pull request: an admin adds a ruleset (Settings → Rules → Rulesets) or a branch protection rule that requires one, so that only what a human merges reaches it`,
  };
}

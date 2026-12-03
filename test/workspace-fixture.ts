import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CodeHost } from "../src/host/host.js";
import { main } from "../src/main.js";
import { fakeHost } from "./fake-host.js";

export const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

export const INIT = `{
  "feature_name": "{{FEATURE_NAME}}",
  "language": "en",
  "approvals": { "tasks": { "approved": false } }
}
`;

/** The configuration of a project across three repositories: a hub, `acme/acme-api`, `acme/acme-web`. */
export const MULTI_CONFIG = {
  version: 1,
  language: "en",
  hub: "acme/acme-project",
  components: [
    { name: "api", repo: "acme/acme-api", role: "API" },
    { name: "web", repo: "acme/acme-web", role: "Web" },
  ],
  host: { kind: "github" },
  tracker: { kind: "files" },
  engine: { kind: "cc-sdd" },
  review: { reviewer: "subagent" },
};

export interface MultiRepo {
  base: string;
  /** The hub's main checkout. */
  hub: string;
  /** Bare remotes by `owner/name`. */
  remotes: Map<string, string>;
  hosts: Map<string, ReturnType<typeof fakeHost>>;
  cupola: (cwd: string, ...argv: string[]) => Promise<Record<string, unknown>>;
  run: (cwd: string, ...argv: string[]) => Promise<{ code: number; out: string }>;
}

/**
 * Bare remotes at `<base>/remotes/<owner>/<name>.git`, each seeded with the
 * configuration (and the hub with its epics), and the hub cloned. Hosts are
 * fake, one per repository, found by the checkout's `cupola.repo` or origin.
 */
export function multiRepo(
  config: object = MULTI_CONFIG,
  /** A real host for some repositories (by `owner/name`), the others staying fake. */
  real?: (slug: string, root: string) => CodeHost | undefined,
): MultiRepo {
  const base = mkdtempSync(join(tmpdir(), "cupola-multi-"));
  const remotes = new Map<string, string>();
  const slugs = [
    (config as { hub: string }).hub,
    ...new Set((config as { components: { repo?: string }[] }).components.map((c) => c.repo)),
  ].filter((s, i, all): s is string => !!s && all.indexOf(s) === i);
  for (const slug of slugs) {
    const remote = join(base, "remotes", `${slug}.git`);
    mkdirSync(remote, { recursive: true });
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
    const seed = join(base, "seed", slug);
    execFileSync("git", ["clone", "-q", remote, seed], { stdio: "ignore" });
    git(seed, "config", "user.email", "ana@example.com");
    git(seed, "config", "user.name", "Ana");
    // With every document in the hub, the other repositories hold only code.
    const codeOnly = (config as { documents?: string }).documents === "hub" && slug !== slugs[0];
    if (!codeOnly) {
      mkdirSync(join(seed, ".cupola"));
      writeFileSync(join(seed, ".cupola", "config.json"), JSON.stringify(config, null, 2));
      mkdirSync(join(seed, ".kiro", "settings", "templates", "specs"), { recursive: true });
      writeFileSync(join(seed, ".kiro", "settings", "templates", "specs", "init.json"), INIT);
    }
    writeFileSync(join(seed, "README.md"), `# ${slug}\n`);
    git(seed, "add", ".");
    git(seed, "commit", "-qm", "init");
    git(seed, "push", "-q", "origin", "HEAD:main");
    remotes.set(slug, remote);
  }
  const hub = join(base, "ws", "acme-project");
  execFileSync("git", ["clone", "-q", remotes.get(slugs[0] as string) as string, hub], {
    stdio: "ignore",
  });
  git(hub, "config", "user.email", "ana@example.com");
  git(hub, "config", "user.name", "Ana");
  const hosts = new Map<string, ReturnType<typeof fakeHost>>();
  for (const s of slugs) hosts.set(s, fakeHost());
  const slugOf = (root: string): string => {
    let named = "";
    try {
      named = git(root, "config", "--get", "cupola.repo");
    } catch {
      named = "";
    }
    if (named) return named;
    const url = git(root, "remote", "get-url", "origin");
    const m = /remotes\/(.+)\.git$/.exec(url);
    return m?.[1] ?? "";
  };
  const run = async (cwd: string, ...argv: string[]) => {
    const out: string[] = [];
    const code = await main([...argv, "--json"], {
      out: (l) => out.push(l),
      err: (l) => out.push(l),
      cwd,
      env: { CUPOLA_SESSION: "s1" },
      host: (root) => {
        const own = real?.(slugOf(root), root);
        if (own) return own;
        const h = hosts.get(slugOf(root));
        if (!h) throw new Error(`no fake host for ${root}`);
        return h;
      },
      now: () => new Date("2026-11-20T09:00:00Z"),
      // `cupola init` in a repository: the spec engine's files, without fetching it.
      engine: async () => [
        {
          path: ".claude/skills/kiro-impl/SKILL.md",
          content: "---\nname: kiro-impl\ndisable-model-invocation: true\n---\n",
        },
        {
          path: ".claude/skills/kiro-discovery/SKILL.md",
          content: "---\nname: kiro-discovery\ndisable-model-invocation: true\n---\n",
        },
        {
          path: ".kiro/settings/templates/specs/design.md",
          content: "# Design\n\n## Architecture\n",
        },
        { path: ".kiro/settings/templates/specs/requirements.md", content: "# Requirements\n" },
        { path: ".kiro/settings/templates/specs/init.json", content: INIT },
      ],
    });
    return { code, out: out.join("\n") };
  };
  const cupola = async (cwd: string, ...argv: string[]) => {
    const { code, out } = await run(cwd, ...argv);
    if (code !== 0) throw new Error(out);
    return JSON.parse(out);
  };
  return { base, hub, remotes, hosts, cupola, run };
}

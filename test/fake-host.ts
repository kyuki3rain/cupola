import type { Change, CodeHost } from "../src/host/host.js";

/** An in-memory code host: changes keyed by branch. */
export interface FakeHost extends CodeHost {
  changes: Map<string, Change & { base: string; title: string; body: string }>;
  /** When set, opening a change fails with this message (and makes no change). */
  openFails?: string;
  /** Files by `<branch>:<path>`, for `readFile`. */
  files: Map<string, string>;
  /** The numbers of the changes whose title and description were replaced, in order. */
  updates: number[];
  /** The retargets made, as `<number>:<base>`. */
  retargets: string[];
  /** The branches that exist on the remote. */
  remote: Set<string>;
}

export function fakeHost(initial?: Change & { branch?: string }): FakeHost {
  const changes: FakeHost["changes"] = new Map();
  if (initial) {
    changes.set(initial.branch ?? "*", { ...initial, base: "main", title: "", body: "" });
  }
  const byNumber = (n: number) => {
    for (const c of changes.values()) if (c.number === n) return c;
    throw new Error(`no change #${n}`);
  };
  const host: FakeHost = {
    changes,
    files: new Map(),
    updates: [],
    retargets: [],
    remote: new Set(),
    async findChange(branch) {
      const c = changes.get(branch) ?? changes.get("*");
      return c
        ? {
            number: c.number,
            url: c.url,
            state: c.state,
            draft: c.draft,
            base: c.base,
            title: c.title,
            body: c.body,
            ...(c.head ? { head: c.head } : {}),
            ...(c.author ? { author: c.author } : {}),
            ...(c.conflicting === undefined ? {} : { conflicting: c.conflicting }),
          }
        : undefined;
    },
    async readFile(branch, path) {
      return host.files.get(`${branch}:${path}`);
    },
    async fileUrl(branch, path) {
      return `https://example.test/blob/${branch}/${path}`;
    },
    async remoteBranches(patterns) {
      const res = patterns.map((p) => new RegExp(`^${p.split("*").join(".*")}$`));
      return [...host.remote].filter((b) => res.some((r) => r.test(b)));
    },
    async openChange({ branch, base, title, body, draft }) {
      if (host.openFails) throw new Error(host.openFails);
      const number = changes.size + 1;
      const c = {
        number,
        url: `https://example.test/pr/${number}`,
        state: "open" as const,
        draft,
        base,
        title,
        body,
      };
      changes.set(branch, c);
      return { number, url: c.url, state: c.state, draft };
    },
    async updateChange(number, { title, body }) {
      const c = byNumber(number);
      c.title = title;
      c.body = body;
      host.updates.push(number);
    },
    async retargetChange(number, base) {
      byNumber(number).base = base;
      host.retargets.push(`${number}:${base}`);
    },
    async closeChange(number) {
      byNumber(number).state = "closed";
    },
    async markReady(number) {
      byNumber(number).draft = false;
    },
    async markDraft(number) {
      byNumber(number).draft = true;
    },
  };
  return host;
}

import { type GithubRepo, githubAdapter } from "../../src/adapters/github.js";
import type { Forum, HostComment, HostReaction } from "../../src/adapters/github-forum.js";
import type { Event, LoggedEvent } from "../../src/core/events.js";
import type { Log } from "../../src/core/log.js";
import type { AdapterRun } from "../../src/core/sync.js";
import { type FakeHost, fakeHost } from "../fake-host.js";

/** A log in memory: the order of appending is the order, each event its own commit. */
export function memoryLog(initial: Event[] = []): Log & { all: Event[] } {
  const all = [...initial];
  return {
    all,
    async append(event) {
      all.push(event);
      return { commit: `c${all.length}` };
    },
    async read(since) {
      const from = since ? Number(since.slice(1)) : 0;
      const events: LoggedEvent[] = all
        .map((event, i) => ({ commit: `c${i + 1}`, event }))
        .slice(from);
      return { events, tip: all.length === 0 ? undefined : `c${all.length}`, skipped: [] };
    },
  };
}

/** The comments and reactions of a host in memory; what was written is kept for the tests to count. */
export interface FakeForum extends Forum {
  comments_: Map<number, HostComment[]>;
  reactions_: Map<string, HostReaction[]>;
  closers: Map<number, string>;
  /** What each login is to the repository, for the reactions and closes that carry none. */
  associations: Map<string, string>;
  writes: string[];
  failing: boolean;
  /** The reactions the account made, as `<comment>:<content>`; and whether reacting fails. */
  reacted: string[];
  reactFails: boolean;
  /** A person comments on a pull request. */
  comment(
    number: number,
    author: string,
    body: string,
    bot?: boolean,
    association?: string,
  ): string;
  react(commentId: string, author: string, content: string): void;
}

export function fakeForum(): FakeForum {
  let n = 100;
  const forum: FakeForum = {
    comments_: new Map(),
    reactions_: new Map(),
    closers: new Map(),
    associations: new Map(),
    writes: [],
    failing: false,
    reacted: [],
    reactFails: false,
    comment(number, author, body, bot = false, association) {
      const id = String(++n);
      const list = forum.comments_.get(number) ?? [];
      list.push({
        id,
        author,
        bot,
        body,
        ...(association ? { association } : {}),
        at: `2026-12-07T00:00:${String(n % 60).padStart(2, "0")}Z`,
      });
      forum.comments_.set(number, list);
      return id;
    },
    react(commentId, author, content) {
      const list = forum.reactions_.get(commentId) ?? [];
      list.push({ id: String(++n), author, bot: false, content });
      forum.reactions_.set(commentId, list);
    },
    async comments(number) {
      if (forum.failing) throw new Error("GitHub: rate limit exceeded");
      return (forum.comments_.get(number) ?? []).map((c) => ({
        ...c,
        eyes: (forum.reactions_.get(c.id) ?? []).filter((r) => r.content === "eyes").length,
      }));
    },
    async post(number, body) {
      if (forum.failing) throw new Error("GitHub: rate limit exceeded");
      forum.writes.push(`post #${number}`);
      return forum.comment(number, "cupola-account", body);
    },
    async edit(commentId, body) {
      forum.writes.push(`edit ${commentId}`);
      for (const list of forum.comments_.values())
        for (const c of list) if (c.id === commentId) c.body = body;
    },
    async addReaction(commentId, content) {
      if (forum.reactFails) throw new Error("GitHub: forbidden");
      forum.reacted.push(`${commentId}:${content}`);
      forum.react(commentId, "cupola-account", content);
    },
    async account() {
      return "cupola-account";
    },
    async reactions(commentId) {
      return (forum.reactions_.get(commentId) ?? []).map((r) => ({ ...r }));
    },
    async closedBy(number) {
      return forum.closers.get(number);
    },
    async association(login) {
      return forum.associations.get(login);
    },
  };
  return forum;
}

export function rig(events: Event[], trusted: (p: string) => boolean = () => true) {
  const log = memoryLog(events);
  const host: FakeHost = fakeHost();
  const forum = fakeForum();
  const repo: GithubRepo = { host, forum, base: () => "main" };
  const adapter = githubAdapter({ repo: () => repo });
  const run: AdapterRun = {
    adapters: [adapter],
    trusted,
    now: () => new Date("2026-12-08T00:00:00Z"),
  };
  return { log, host, forum, adapter, run };
}

import { type GithubRepo, githubAdapter } from "../../src/adapters/github.js";
import type { Forum, HostComment, HostEvent, HostReview } from "../../src/adapters/github-forum.js";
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

/** A host's comments, reviews and history in memory; what was written is kept for the tests to count. */
export interface FakeForum extends Forum {
  comments_: Map<number, HostComment[]>;
  reviews_: Map<number, HostReview[]>;
  events_: Map<number, HostEvent[]>;
  /** Who closed a pull request: its history then ends with that close. */
  closers: Map<number, string>;
  /** What each login is to the repository, for the labels and closes that carry none. */
  associations: Map<string, string>;
  writes: string[];
  failing: boolean;
  /** A person comments on a pull request (never read as input). */
  comment(
    number: number,
    author: string,
    body: string,
    bot?: boolean,
    association?: string,
  ): string;
  /** A person reviews a pull request; `at` defaults to a time after every event the tests make. */
  review(
    number: number,
    author: string,
    state: string,
    body?: string,
    opts?: { at?: string; association?: string; bot?: boolean },
  ): string;
  /** A person puts a label on a pull request, or takes it off. */
  label(number: number, actor: string, label: string, on?: boolean, at?: string): string;
}

export function fakeForum(): FakeForum {
  let n = 100;
  /** Times after every event the builders make (2026-12-07T00:00:xx). */
  const later = () => new Date(Date.UTC(2026, 11, 7, 12, 0, n)).toISOString();
  const forum: FakeForum = {
    comments_: new Map(),
    reviews_: new Map(),
    events_: new Map(),
    closers: new Map(),
    associations: new Map(),
    writes: [],
    failing: false,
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
    review(number, author, state, body = "", opts = {}) {
      const id = String(++n);
      const list = forum.reviews_.get(number) ?? [];
      list.push({
        id,
        author,
        bot: opts.bot ?? false,
        state,
        body,
        at: opts.at ?? later(),
        ...(opts.association ? { association: opts.association } : {}),
      });
      forum.reviews_.set(number, list);
      return id;
    },
    label(number, actor, label, on = true, at) {
      const id = String(++n);
      const list = forum.events_.get(number) ?? [];
      list.push({
        id,
        event: on ? "labeled" : "unlabeled",
        actor,
        bot: false,
        label,
        at: at ?? later(),
      });
      forum.events_.set(number, list);
      return id;
    },
    async comments(number) {
      if (forum.failing) throw new Error("GitHub: rate limit exceeded");
      return (forum.comments_.get(number) ?? []).map((c) => ({ ...c }));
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
    async account() {
      return "cupola-account";
    },
    async reviews(number) {
      if (forum.failing) throw new Error("GitHub: rate limit exceeded");
      return (forum.reviews_.get(number) ?? []).map((r) => ({ ...r }));
    },
    async events(number) {
      if (forum.failing) throw new Error("GitHub: rate limit exceeded");
      const list = (forum.events_.get(number) ?? []).map((e) => ({ ...e }));
      const closer = forum.closers.get(number);
      if (closer)
        list.push({
          id: `closed-${number}`,
          event: "closed",
          actor: closer,
          bot: false,
          at: later(),
        });
      return list;
    },
    async removeLabel(number, label) {
      forum.writes.push(`unlabel #${number} ${label}`);
      forum.label(number, "cupola-account", label, false);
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

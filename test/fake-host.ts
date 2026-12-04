import type { Answer, Change, Check, CodeHost, Feedback, Reaction } from "../src/host/host.js";

/** An in-memory code host: changes keyed by branch. */
export interface FakeHost extends CodeHost {
  changes: Map<string, Change & { base: string; title: string; body: string }>;
  requested: { number: number; reviewer: string }[];
  given: { feedback: Feedback[]; answers: Answer[] };
  answered: { number: number; id: string; body: string; settle: boolean }[];
  /** People's reactions on the changes; a reply answers one. */
  people: Reaction[];
  replied: { number: number; id: string; body: string }[];
  ci: Check[];
  ciConfigured: boolean;
  closed: { number: number; comment: string }[];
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
    requested: [],
    given: { feedback: [], answers: [] },
    answered: [],
    people: [],
    replied: [],
    ci: [],
    ciConfigured: false,
    closed: [],
    async findChange(branch) {
      const c = changes.get(branch) ?? changes.get("*");
      return c
        ? {
            number: c.number,
            url: c.url,
            state: c.state,
            draft: c.draft,
            ...(c.head ? { head: c.head } : {}),
          }
        : undefined;
    },
    async openChange({ branch, base, title, body, draft }) {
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
    async body(number) {
      return byNumber(number).body;
    },
    async reach(change) {
      return { read: change.url, merge: "merge it", reactions: true };
    },
    async setBody(number, body) {
      byNumber(number).body = body;
    },
    async markReady(number) {
      byNumber(number).draft = false;
    },
    async closeChange(number, comment) {
      byNumber(number).state = "closed";
      host.closed.push({ number, comment });
    },
    async markDraft(number) {
      byNumber(number).draft = true;
    },
    async requestReview(number, reviewer) {
      host.requested.push({ number, reviewer });
    },
    async feedback() {
      return host.given;
    },
    async answer(number, id, body, settle) {
      host.answered.push({ number, id, body, settle });
      const f = host.given.feedback.find((x) => x.id === id);
      if (f) {
        f.answered = true;
        if (settle) f.open = false;
      }
    },
    async reactions() {
      return host.people.map((r) => ({ ...r }));
    },
    async reply(number, id, body) {
      host.replied.push({ number, id, body });
      const r = host.people.find((x) => x.id === id);
      if (!r) throw new Error(`no reaction ${id}`);
      r.answered = true;
    },
    async hasCi() {
      return host.ciConfigured;
    },
    async checks() {
      return host.ci;
    },
  };
  return host;
}

import {
  type About,
  aboutKey,
  type By,
  CONFIRM_OPTIONS,
  type Event,
  type Gate,
  HOLD_OPTIONS,
  type MessageKind,
  REJECT_OPTION,
  STALE_OPTIONS,
  type WorkKind,
} from "./events.js";

/**
 * Everything but the log is derived from the log, here: one reducer over the
 * ordered events (docs/model.md, "State"). Nothing in it reads a clock, a
 * file, or git, so the same events always give the same answer.
 *
 * A work's state is moved only by the fixed events of "States and the events
 * that move them": a merge for a gate, a confirmed hold, and the answers to
 * the hold question. Free text (`words.received`) never moves anything.
 * One function (`choose`) checks every choice, so that rule is the code.
 */

export type State = "before-g1" | "running" | "held" | "stopped" | "done";

export interface DeriveInput {
  /** Whose choices and words count. Decided here, so changing trust needs no re-ingesting. */
  trusted: (person: string, association?: string) => boolean;
  /**
   * The specs of an epic: the model reads them from the epic's document as
   * merged at G1, which the log does not hold. When this does not know (or
   * is not given), the specs seen in the log are used.
   */
  specs?: (work: string) => string[] | undefined;
}

export interface OpenMessage {
  id: string;
  /** Position in the log: the order of asking. */
  seq: number;
  /** When it was asked: an act on a host counts for it only when it came later. */
  at: string;
  about: About;
  messageKind: MessageKind;
  text: string;
  blocking: boolean;
  addressee?: string;
  options: { key: string; label?: string | undefined }[];
  recommendation?: string;
  gate?: Gate;
  proposal?: Extract<Event, { kind: "message.opened" }>["proposal"];
  proposals?: Extract<Event, { kind: "message.opened" }>["proposals"];
  follows?: string;
  /** For a question about a stale holder: the request that choosing `release` frees. */
  releases?: string;
}

/** The specs of an epic that are still part of it: every one the log has seen, but the dropped. */
export const liveSpecs = (w: WorkState): SpecState[] =>
  Object.values(w.specs).filter((s) => !s.dropped);

/** A No-Go that said nothing of what was wrong: its author is asked, before the work goes on. */
export interface Unexplained {
  /** The gate message that was answered. */
  message: string;
  about: About;
  gate?: Gate;
  by: string;
}

/** What the AI said that needs no answer: it is recorded, and never open. */
export interface Reply {
  id: string;
  seq: number;
  about: About;
  text: string;
}

export interface Request {
  id: string;
  resource: string;
  /** What the request was made for: a spec's phase, an epic's, a work. */
  about: About;
  by: By;
  at: string;
  seq: number;
  /** Where the requester ran, when it said (see `lock.requested`). */
  host?: string;
  process?: { pid: number };
  released?: { by: By; at: string; reason?: string };
}

export interface ChangeState {
  change: string;
  about: About;
  gate: Gate;
  repo: string;
  ref: string;
  head?: string;
  /** The branch it is made against; the default branch when absent. */
  base?: string;
  status: "open" | "merged" | "closed";
  /** When it was merged (the first `change.merged` for it): what tells which of several merged last. */
  mergedAt?: string;
  /** Who closed it by hand (a person closing the pull request): the AI never closes a change that way. */
  byHand?: string;
}

export interface WorkState {
  id: string;
  kind: WorkKind;
  component: string;
  state: State;
  /** Where a held work goes back to on "go on". */
  heldFrom?: "before-g1" | "running";
  /** Who held it: the hold question is asked of them, whether they said "wait" or closed a change by hand. */
  heldBy?: string;
  /**
   * Rethought and not yet through G1 again: the epic is rewritten with a decision for
   * each spec (keep, redo, drop) before it is opened for G1.
   */
  rethinking?: boolean;
  cases: string[];
  /** For an operation: the runbook it follows and the parameters it is given. */
  runbook?: string;
  params?: Record<string, string>;
  /** For an operation: where it came from, in the words of its creation ("the release of epic <id> ..."). */
  from?: string;
  /** Why a stopped work was stopped. */
  stopReason?: string;
  specs: Record<string, SpecState>;
}

export interface SpecState {
  id: string;
  /** Done once its G2 is merged; until then it follows its epic; `dropped` once a rethink ended it. */
  state: State | "dropped";
  /** A rethink dropped it: it counts for nothing any more (no gate, no step, not in any list). */
  dropped?: true;
  /** Raised from light to full (the initial mode is in the epic's document). */
  raisedToFull: boolean;
}

export interface CaseState {
  id: string;
  state: "open" | "resolved";
  /** A person marked it ready to be worked on; until then it is in the backlog. */
  ready: boolean;
  /**
   * The last judgment. "not-met" leaves the case open: it is judged again once more work is linked.
   */
  outcome?: "met" | "not-met" | "withdrawn";
  works: string[];
  /** The works that were linked when the case was last judged not met (they are not judged again). */
  judged: string[];
}

export interface Words {
  id: string;
  seq: number;
  about: About;
  by: By;
  text: string;
  /** False for an author who is not trusted: kept as information, never acted on. */
  trusted: boolean;
  interpreted: boolean;
}

export interface Rejected {
  seq: number;
  kind: Event["kind"];
  reason: string;
}

/** A counted answer, with what it answered: the question's words and what it was about. */
export interface Answer {
  option: string;
  by: By;
  why?: string;
  about: About;
  messageKind: OpenMessage["messageKind"];
  text: string;
  recommendation?: string;
}

export interface Derived {
  works: Record<string, WorkState>;
  cases: Record<string, CaseState>;
  /** Open messages, oldest first. */
  open: OpenMessage[];
  /** Words nobody interpreted yet (trusted authors only), oldest first. */
  uninterpreted: Words[];
  /** Every words recorded, read or not: evidence of what was said, and why a work was held or rewritten. */
  words: Words[];
  /** Messages that were open once and are not now: answered, closed by their gate, or moot. */
  closedMessages: string[];
  /** No-Gos that gave no reason and have no follow-up yet. */
  unexplained: Unexplained[];
  /** What the AI said that needed no answer, oldest first. */
  replies: Reply[];
  /** Per resource: who holds it (the earliest unreleased request) and who waits, in order. */
  locks: Record<string, { holder: Request; waiting: Request[] }>;
  requests: Record<string, Request>;
  /** Per request, the questions asked about its holder going stale: how many, and when last asked or answered. */
  staleAsks: Record<string, { count: number; at: string }>;
  /** The counted answer to each message that was answered: the option, who chose it, and why. */
  answers: Record<string, Answer>;
  /** Every change, by its id: what git is asked about (merges) and what a gate waits for. */
  changes: Record<string, ChangeState>;
  /** Phases running now, by the work or spec they run for. */
  running: Record<string, { phase: string; session: string; at: string }>;
  /** Things made outside the repositories and not cleaned up yet. */
  outside: Record<string, { what: string; about: About; cleanup?: string }>;
  /** Events that were recorded but did not count, and why. */
  rejected: Rejected[];
}

interface GateRound {
  about: About;
  gate: Gate;
  changes: Map<string, "open" | "merged" | "closed">;
  passed: boolean;
}

const gateKey = (about: About, gate: Gate) => `${aboutKey(about)}|${gate}`;

/** The work a work or spec event is about. */
function workIdOf(about: About): string | undefined {
  return about.kind === "work" ? about.id : about.kind === "spec" ? about.work : undefined;
}

export function derive(events: Event[], input: DeriveInput): Derived {
  const works: Record<string, WorkState> = {};
  const cases: Record<string, CaseState> = {};
  const messages = new Map<string, OpenMessage>();
  const replies: Reply[] = [];
  const unexplained: Unexplained[] = [];
  const followedUp = new Set<string>();
  /** Messages that were open once: answered, closed by their gate, or moot. They cannot be answered. */
  const gone = new Set<string>();
  const words = new Map<string, Words>();
  const requests: Record<string, Request> = {};
  const order: Request[] = [];
  const running: Derived["running"] = {};
  const outside: Derived["outside"] = {};
  const rejected: Rejected[] = [];
  const gates = new Map<string, GateRound>();
  const changeGate = new Map<string, string>();
  const changes: Derived["changes"] = {};
  const answers: Derived["answers"] = {};
  const staleAsks: Derived["staleAsks"] = {};
  /** When the event being derived was written: what a choice's effects are dated by. */
  let now = "";

  const close = (id: string) => {
    messages.delete(id);
    gone.add(id);
  };

  const spec = (w: WorkState, id: string): SpecState =>
    (w.specs[id] ??= { id, state: "before-g1", raisedToFull: false });

  /** The specs an epic has: its document's when known, else the ones the log has seen. */
  const specsOf = (w: WorkState): string[] =>
    (input.specs?.(w.id) ?? Object.keys(w.specs)).filter((id) => !w.specs[id]?.dropped);

  /** What is open about a work stops mattering when it ends: nobody can answer for it any more. */
  function end(w: WorkState, state: "done" | "stopped"): void {
    w.state = state;
    delete running[`work:${w.id}`];
    for (const [id, m] of messages) if (workIdOf(m.about) === w.id) close(id);
  }

  function reject(seq: number, event: Event, reason: string): void {
    rejected.push({ seq, kind: event.kind, reason });
  }

  /** A gate accepted: the merge of everything its changes are. */
  function pass(about: About, gate: Gate): void {
    const w = works[workIdOf(about) ?? ""];
    for (const [id, m] of messages)
      if (m.messageKind === "gate" && m.gate === gate && aboutKey(m.about) === aboutKey(about))
        close(id);
    if (!w) return;
    if (about.kind === "spec") {
      if (spec(w, about.spec).dropped) return;
      spec(w, about.spec).state = "done";
      // An epic with one spec is that spec: its G2 is the release. With two or more, G3 is.
      const all = specsOf(w);
      // The merge is a fact, so it ends the work even while it is held.
      if (
        all.length === 1 &&
        all[0] === about.spec &&
        (w.state === "running" || w.state === "held")
      )
        end(w, "done");
      return;
    }
    if (gate === "G1" && w.kind === "epic") {
      delete w.rethinking;
      if (w.state === "before-g1") w.state = "running";
      else if (w.state === "held" && w.heldFrom === "before-g1") w.heldFrom = "running";
      return;
    }
    // G2 of a catalog and G3 of an epic end the work.
    if ((gate === "G2" && w.kind === "catalog") || gate === "G3") {
      if (w.state === "running" || w.state === "held") end(w, "done");
    }
  }

  /** What choosing `option` of a message carries out besides answering it, if anything. */
  const proposalOf = (m: OpenMessage, option: string) =>
    m.messageKind !== "confirmation"
      ? undefined
      : option === CONFIRM_OPTIONS.confirm
        ? m.proposal
        : m.proposals?.[option];

  /**
   * The one path every choice goes through, checked and not yet applied: the
   * message must be open, the key one of its options, the author a trusted
   * person (the addressee decides whose turn it is, not who may answer). Returns why not. A confirmation is checked
   * together with what it carries out, so that it never closes for nothing.
   */
  function check(
    messageId: string,
    option: string,
    by: By,
    why: string | undefined,
  ): string | undefined {
    const m = messages.get(messageId);
    if (!m)
      return gone.has(messageId) ? "the message is no longer open" : "there is no such message";
    if (by.kind !== "person") return "only a person can choose";
    if (!input.trusted(by.id, by.association)) return "the author is not trusted";
    if (!m.options.some((o) => o.key === option)) return `${option} is not one of its options`;
    // Only a departure needs a reason; taking the recommendation, or having none, needs none.
    if (
      m.recommendation !== undefined &&
      option !== m.recommendation &&
      m.messageKind !== "confirmation" &&
      !why?.trim()
    )
      return "departing from the recommendation takes a reason";
    const w = works[workIdOf(m.about) ?? ""];
    if (m.messageKind === "hold-question") {
      if (w?.state !== "held") return "the work is not held";
      if (option === HOLD_OPTIONS.rethink && w.kind !== "epic")
        return "only an epic can be rethought";
      if (option === HOLD_OPTIONS.stop && !why?.trim()) return "stopping takes a reason";
    }
    const p = proposalOf(m, option);
    if (p?.kind === "answer") return check(p.message, p.option, by, p.why ?? why);
    if (p?.kind === "hold" && (!w || (w.state !== "running" && w.state !== "before-g1")))
      return "the work cannot be held now";
    return undefined;
  }

  /** Carries out a choice that `check` accepted. */
  function apply(messageId: string, option: string, by: By, why: string | undefined): void {
    const m = messages.get(messageId);
    if (!m || by.kind !== "person") return;
    const w = works[workIdOf(m.about) ?? ""];
    close(messageId);
    answers[messageId] = {
      option,
      by,
      ...(why === undefined ? {} : { why }),
      about: m.about,
      messageKind: m.messageKind,
      text: m.text,
      ...(m.recommendation === undefined ? {} : { recommendation: m.recommendation }),
    };
    if (m.messageKind === "gate" && option === REJECT_OPTION && !why?.trim())
      unexplained.push({
        message: messageId,
        about: m.about,
        ...(m.gate === undefined ? {} : { gate: m.gate }),
        by: by.id,
      });
    // A question about a stale holder: `release` frees it; any answer starts the quiet interval.
    if (m.releases !== undefined) {
      const ask = staleAsks[m.releases];
      if (ask) ask.at = now;
      const r = requests[m.releases];
      if (option === STALE_OPTIONS.release && r && !r.released)
        r.released = {
          by,
          at: now,
          reason: why?.trim() ? `chose release: ${why}` : "chose release",
        };
    }
    // A confirmation carries out what it proposed, as the confirming person's own choice.
    const p = proposalOf(m, option);
    if (p?.kind === "answer") apply(p.message, p.option, by, p.why ?? why);
    else if (p?.kind === "hold" && w) {
      w.heldFrom = w.state === "before-g1" ? "before-g1" : "running";
      w.heldBy = by.id;
      w.state = "held";
    }
    if (m.messageKind === "hold-question" && w) {
      if (option === HOLD_OPTIONS.goOn) w.state = w.heldFrom ?? "running";
      else if (option === HOLD_OPTIONS.rethink) {
        // Back through G1; its next change opens a new round of that gate.
        w.state = "before-g1";
        w.rethinking = true;
      } else if (option === HOLD_OPTIONS.stop) {
        if (why !== undefined) w.stopReason = why;
        end(w, "stopped");
      }
      delete w.heldFrom;
      delete w.heldBy;
    }
  }

  function choose(
    messageId: string,
    option: string,
    by: By,
    why: string | undefined,
  ): string | undefined {
    const bad = check(messageId, option, by, why);
    if (!bad) apply(messageId, option, by, why);
    return bad;
  }

  for (const [seq, event] of events.entries()) {
    now = event.at;
    switch (event.kind) {
      case "case.opened":
        if (event.about.kind === "case" && !cases[event.about.id])
          cases[event.about.id] = {
            id: event.about.id,
            state: "open",
            ready: false,
            works: [],
            judged: [],
          };
        else reject(seq, event, "a case is opened about itself, once");
        break;
      case "case.readied":
      case "case.unreadied": {
        const c = event.about.kind === "case" ? cases[event.about.id] : undefined;
        if (!c) {
          reject(seq, event, "there is no such case");
          break;
        }
        // Only a person decides that a case is to be worked on (docs/model.md, "Case").
        if (event.by.kind !== "person" || !input.trusted(event.by.id, event.by.association)) {
          reject(seq, event, "only a trusted person makes a case ready, or takes it back");
          break;
        }
        if (c.state === "resolved") {
          reject(seq, event, "the case is resolved already");
          break;
        }
        c.ready = event.kind === "case.readied";
        break;
      }
      case "work.held": {
        const w = works[workIdOf(event.about) ?? ""];
        if (!w) {
          reject(seq, event, "there is no such work");
          break;
        }
        if (event.by.kind !== "person" || !input.trusted(event.by.id, event.by.association)) {
          reject(seq, event, "only a trusted person holds a work");
          break;
        }
        // Held already (by words confirmed, or another act): nothing more; a work that ended stays ended.
        if (w.state === "running" || w.state === "before-g1") {
          w.heldFrom = w.state;
          w.heldBy = event.by.id;
          w.state = "held";
        } else if (w.state !== "held") reject(seq, event, "the work has ended");
        break;
      }
      case "case.linked":
      case "case.unlinked": {
        const c = event.about.kind === "case" ? cases[event.about.id] : undefined;
        if (!c) {
          reject(seq, event, "there is no such case");
          break;
        }
        c.works = c.works.filter((x) => x !== event.work);
        if (event.kind === "case.linked") c.works.push(event.work);
        const w = works[event.work];
        if (w) {
          w.cases = w.cases.filter((x) => x !== c.id);
          if (event.kind === "case.linked") w.cases.push(c.id);
        }
        break;
      }
      case "case.resolved": {
        const c = event.about.kind === "case" ? cases[event.about.id] : undefined;
        if (!c) {
          reject(seq, event, "there is no such case");
          break;
        }
        // A person judges whether the need is met (docs/model.md, "Case"): never the AI.
        if (event.by.kind !== "person" || !input.trusted(event.by.id, event.by.association)) {
          reject(seq, event, "only a trusted person resolves a case");
          break;
        }
        if (c.state === "resolved") {
          reject(seq, event, "the case is resolved already");
          break;
        }
        c.outcome = event.outcome;
        if (event.outcome === "not-met") {
          // Not solved yet: the case stays open and ready, and waits for work that was not judged.
          c.judged = [...c.works];
          c.ready = true;
          break;
        }
        c.state = "resolved";
        for (const [id, m] of messages)
          if (m.about.kind === "case" && m.about.id === c.id) close(id);
        break;
      }
      case "work.created": {
        if (works[event.work]) {
          reject(seq, event, "the work exists");
          break;
        }
        works[event.work] = {
          id: event.work,
          kind: event.workKind,
          component: event.component,
          // A catalog or an operation starts in Running: it passes no G1.
          state: event.workKind === "epic" ? "before-g1" : "running",
          cases: [...event.cases],
          ...(event.runbook === undefined ? {} : { runbook: event.runbook }),
          ...(event.params === undefined ? {} : { params: event.params }),
          ...(event.workKind === "operation" ? { from: event.from } : {}),
          specs: {},
        };
        for (const id of event.cases) cases[id]?.works.push(event.work);
        break;
      }
      case "spec.mode-raised": {
        const w = works[workIdOf(event.about) ?? ""];
        if (!w || event.about.kind !== "spec") {
          reject(seq, event, "there is no such spec");
          break;
        }
        spec(w, event.about.spec).raisedToFull = true;
        break;
      }
      case "spec.dropped": {
        const w = works[workIdOf(event.about) ?? ""];
        const s = w && event.about.kind === "spec" ? spec(w, event.about.spec) : undefined;
        if (w?.kind !== "epic" || event.about.kind !== "spec" || !s) {
          reject(seq, event, "there is no such spec");
          break;
        }
        if (s.state === "done") {
          reject(seq, event, "the spec is accepted: its work is in the epic's branch");
          break;
        }
        s.dropped = true;
        s.state = "dropped";
        delete running[aboutKey(event.about)];
        // Nothing of it is open any more: its gate is moot, and so is whatever it asked.
        for (const [id, m] of messages) if (aboutKey(m.about) === aboutKey(event.about)) close(id);
        for (const c of Object.values(changes))
          if (aboutKey(c.about) === aboutKey(event.about) && c.status === "open") {
            c.status = "closed";
            const round = gates.get(changeGate.get(c.change) ?? "");
            round?.changes.set(c.change, "closed");
          }
        break;
      }
      case "phase.started":
        running[aboutKey(event.about)] = {
          phase: event.phase,
          session: event.session,
          at: event.at,
        };
        if (event.about.kind === "spec") {
          const w = works[event.about.work];
          if (w) spec(w, event.about.spec);
        }
        break;
      case "phase.finished":
        delete running[aboutKey(event.about)];
        // A spec sent back after its G2 was merged (a refused G3, a rethink) is not done any more.
        if (event.outcome.kind === "redo" && event.about.kind === "spec") {
          const w = works[event.about.work];
          const s = w?.specs[event.about.spec];
          if (w && s && s.state === "done" && w.state !== "done") s.state = "running";
        }
        // A spec sent back (a redo, as a rethink does) leaves the gate it had open moot.
        if (event.outcome.kind === "redo")
          for (const [id, m] of messages)
            if (m.messageKind === "gate" && aboutKey(m.about) === aboutKey(event.about)) close(id);
        break;
      case "outside.created":
        outside[event.id] = {
          what: event.what,
          about: event.about,
          ...(event.cleanup === undefined ? {} : { cleanup: event.cleanup }),
        };
        break;
      case "outside.cleaned":
        delete outside[event.outside];
        break;
      case "step.recorded": {
        const w = works[workIdOf(event.about) ?? ""];
        // An operation ends when its last step is recorded (done), or when it is stopped.
        if (w?.kind === "operation" && w.state === "running" && event.last && event.result === "ok")
          end(w, "done");
        break;
      }
      case "words.received": {
        const trusted =
          event.by.kind === "person" && input.trusted(event.by.id, event.by.association);
        words.set(event.id, {
          id: event.id,
          seq,
          about: event.about,
          by: event.by,
          text: event.text,
          trusted,
          interpreted: false,
        });
        break;
      }
      case "words.interpreted": {
        const found = words.get(event.words);
        if (!found) {
          reject(seq, event, "there are no such words");
          break;
        }
        found.interpreted = true;
        break;
      }
      case "message.opened":
        if (
          messages.has(event.id) ||
          gone.has(event.id) ||
          replies.some((r) => r.id === event.id)
        ) {
          reject(seq, event, "the message exists");
          break;
        }
        if (event.messageKind === "reply") {
          replies.push({ id: event.id, seq, about: event.about, text: event.text });
          break;
        }
        messages.set(event.id, {
          id: event.id,
          seq,
          at: event.at,
          about: event.about,
          messageKind: event.messageKind,
          text: event.text,
          blocking: event.blocking,
          ...(event.addressee === undefined ? {} : { addressee: event.addressee }),
          options: event.options,
          ...(event.recommendation === undefined ? {} : { recommendation: event.recommendation }),
          ...(event.gate === undefined ? {} : { gate: event.gate }),
          ...(event.proposal === undefined ? {} : { proposal: event.proposal }),
          ...(event.proposals === undefined ? {} : { proposals: event.proposals }),
          ...(event.follows === undefined ? {} : { follows: event.follows }),
          ...(event.releases === undefined ? {} : { releases: event.releases }),
        });
        if (event.releases !== undefined) {
          const ask = staleAsks[event.releases];
          staleAsks[event.releases] = { count: (ask?.count ?? 0) + 1, at: event.at };
        }
        if (event.follows !== undefined) followedUp.add(event.follows);
        break;
      case "choice.made": {
        const why = choose(event.message, event.option, event.by, event.why);
        if (why) reject(seq, event, why);
        break;
      }
      case "change.opened": {
        const key = gateKey(event.about, event.gate);
        let round = gates.get(key);
        // A change for a gate that was passed starts a new round: a spec redone after a rethink.
        if (!round || round.passed) {
          round = { about: event.about, gate: event.gate, changes: new Map(), passed: false };
          gates.set(key, round);
          if (event.about.kind === "spec") {
            const w = works[event.about.work];
            const s = w && spec(w, event.about.spec);
            if (s && s.state === "done" && w?.state !== "done") s.state = "running";
          }
        }
        round.changes.set(event.change, "open");
        changeGate.set(event.change, key);
        changes[event.change] = {
          change: event.change,
          about: event.about,
          gate: event.gate,
          repo: event.repo,
          ref: event.ref,
          ...(event.head === undefined ? {} : { head: event.head }),
          ...(event.base === undefined ? {} : { base: event.base }),
          status: "open",
        };
        break;
      }
      case "change.merged":
      case "change.closed": {
        const key = changeGate.get(event.change);
        const round = key ? gates.get(key) : undefined;
        if (!key || !round) {
          reject(seq, event, "there is no such change");
          break;
        }
        // A person closing a change by hand holds the work: only a trusted person's counts.
        const byHand =
          event.kind === "change.closed" && event.by.kind === "person" ? event.by.id : undefined;
        if (
          byHand !== undefined &&
          !input.trusted(byHand, event.by.kind === "person" ? event.by.association : undefined)
        ) {
          reject(seq, event, "the author is not trusted");
          break;
        }
        const wasOpen = changes[event.change]?.status === "open";
        round.changes.set(event.change, event.kind === "change.merged" ? "merged" : "closed");
        const known = changes[event.change];
        if (known) {
          known.status = event.kind === "change.merged" ? "merged" : "closed";
          if (byHand !== undefined) known.byHand = byHand;
          if (event.kind === "change.merged") known.mergedAt ??= event.at;
        }
        if (byHand !== undefined && wasOpen && !round.passed) {
          // With nothing left to accept, the gate's message is moot; resuming opens a new round.
          if ([...round.changes.values()].every((s) => s === "closed"))
            for (const [id, m] of messages)
              if (
                m.messageKind === "gate" &&
                m.gate === round.gate &&
                aboutKey(m.about) === aboutKey(round.about)
              )
                close(id);
          const w = works[workIdOf(round.about) ?? ""];
          if (w && (w.state === "running" || w.state === "before-g1")) {
            w.heldFrom = w.state;
            w.heldBy = byHand;
            w.state = "held";
          }
        }
        // Accepted by the merge, and only when every change the gate needs is merged. A change
        // closed by hand is not an acceptance: it is a hold, which is a message, not a state.
        if (event.kind === "change.merged" && !round.passed) {
          const live = [...round.changes.values()].filter((s) => s !== "closed");
          if (live.length > 0 && live.every((s) => s === "merged")) {
            round.passed = true;
            pass(round.about, round.gate);
          }
        }
        break;
      }
      case "lock.requested": {
        if (requests[event.id]) {
          reject(seq, event, "the request exists");
          break;
        }
        const r: Request = {
          id: event.id,
          resource: event.resource,
          about: event.about,
          by: event.by,
          at: event.at,
          seq,
          ...(event.host === undefined ? {} : { host: event.host }),
          ...(event.process === undefined ? {} : { process: event.process }),
        };
        requests[event.id] = r;
        order.push(r);
        break;
      }
      case "lock.released": {
        const r = requests[event.request];
        if (!r) {
          reject(seq, event, "there is no such request");
          break;
        }
        // Releasing twice is harmless; the first release stands.
        r.released ??= {
          by: event.by,
          at: event.at,
          ...(event.reason === undefined ? {} : { reason: event.reason }),
        };
        break;
      }
    }
  }

  // Specs follow their epic until their own G2 is merged.
  for (const w of Object.values(works)) {
    for (const id of specsOf(w)) spec(w, id);
    for (const s of Object.values(w.specs)) if (s.state !== "done" && !s.dropped) s.state = w.state;
  }

  const locks: Derived["locks"] = {};
  for (const r of order) {
    if (r.released) continue;
    const l = locks[r.resource];
    if (l) l.waiting.push(r);
    else locks[r.resource] = { holder: r, waiting: [] };
  }

  const all = [...words.values()];
  return {
    works,
    cases,
    open: [...messages.values()].sort((a, b) => a.seq - b.seq),
    // Once a work has ended nobody can follow up for it.
    unexplained: unexplained.filter((u) => {
      const state = works[workIdOf(u.about) ?? ""]?.state;
      return !followedUp.has(u.message) && state !== "stopped" && state !== "done";
    }),
    replies,
    closedMessages: [...gone],
    uninterpreted: all.filter((w) => w.trusted && !w.interpreted),
    words: all,
    locks,
    requests,
    staleAsks,
    answers,
    changes,
    running,
    outside,
    rejected,
  };
}

/** Whether `about` is within `scope`: the same thing, or a work's own spec. No scope is everything. */
export function within(about: About, scope?: About): boolean {
  if (!scope) return true;
  if (scope.kind === "project") return about.kind === "project";
  if (scope.kind === "case") return about.kind === "case" && about.id === scope.id;
  return workIdOf(about) === workIdOf(scope);
}

export type Next =
  | { kind: "person"; message: OpenMessage }
  | { kind: "ai"; step: "talk"; words: Words[] }
  | { kind: "ai"; step: "hold-question"; work: string; heldBy?: string }
  | { kind: "ai"; step: "no-go-follow-up"; unexplained: Unexplained }
  | { kind: "ai"; step: "run" }
  | { kind: "none" };

export interface Turn {
  /** Open blocking messages: each is a person's turn (the addressee's, or any trusted person's). */
  persons: OpenMessage[];
  /** The AI's turn: nothing blocking is open, or someone's words wait to be read. */
  ai: boolean;
  /** Open messages that do not block, shown so that nothing is hidden. */
  nonBlocking: OpenMessage[];
  /** The one next step: for a person the oldest open question; for the AI, what it does. */
  next: Next;
}

/** Whose turn it is, within `scope` (everything when none), from what is derived. */
export function whoseTurn(d: Derived, scope?: About, person?: string): Turn {
  const inScope = d.open.filter((m) => within(m.about, scope));
  // A person's turn is every blocking message addressed to them, or to anyone trusted.
  const persons = inScope.filter(
    (m) =>
      m.blocking &&
      (person === undefined ||
        m.addressee === undefined ||
        m.addressee.toLowerCase() === person.toLowerCase()),
  );
  const waiting = d.uninterpreted.filter((w) => within(w.about, scope));
  // An operation is a person's to walk through: the AI has nothing to run for it.
  const live = Object.values(d.works).filter(
    (w) =>
      w.kind !== "operation" &&
      (w.state === "running" || w.state === "before-g1") &&
      within({ kind: "work", id: w.id }, scope),
  );
  const held = Object.values(d.works).find(
    (w) =>
      w.state === "held" &&
      within({ kind: "work", id: w.id }, scope) &&
      !d.open.some((m) => m.messageKind === "hold-question" && workIdOf(m.about) === w.id),
  );
  const unexplained = d.unexplained.find((u) => within(u.about, scope));
  const ai =
    persons.length === 0 || waiting.length > 0 || held !== undefined || unexplained !== undefined;
  let next: Next;
  // Words come first: a person who spoke is waiting for the reading, and it may change what is open.
  if (waiting.length > 0) next = { kind: "ai", step: "talk", words: waiting };
  else if (unexplained) next = { kind: "ai", step: "no-go-follow-up", unexplained };
  // The oldest blocking message that is not a gate comes first: a confirmation, a hold question or a
  // follow-up is what stands in the way, and the gate (whose merge the person may think of first) waits.
  else if (persons[0])
    next = {
      kind: "person",
      message: persons.find((m) => m.messageKind !== "gate") ?? persons[0],
    };
  else if (held)
    next = {
      kind: "ai",
      step: "hold-question",
      work: held.id,
      ...(held.heldBy === undefined ? {} : { heldBy: held.heldBy }),
    };
  else if (live.length > 0) next = { kind: "ai", step: "run" };
  else next = { kind: "none" };
  return { persons, ai, nonBlocking: inScope.filter((m) => !m.blocking), next };
}

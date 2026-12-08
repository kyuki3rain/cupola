import type { ChangeState, OpenMessage } from "../core/derive.js";
import { type About, aboutKey, REJECT_OPTION } from "../core/events.js";
import { ordinal, roundOfGate } from "../core/gates.js";
import type { Adapter, Inbound, View, WorkView } from "../core/sync.js";
import type { Change, CodeHost } from "../host/host.js";
import type { Forum, HostComment } from "./github-forum.js";
import {
  EYES,
  isClosed,
  isNotice,
  isOwn,
  isReleaseNote,
  messageOf,
  parseCommand,
  renderClosed,
  renderMessage,
  renderNotice,
  renderReleased,
  type Texts,
  THUMBS_DOWN,
  THUMBS_UP,
  textsOf,
} from "./github-text.js";

/**
 * The GitHub adapter (docs/model.md, "Adapters"). It shows the derived state on pull requests
 * and takes people's input back:
 *
 * - each open change has a pull request, a draft exactly while a person is wanted for something
 *   other than the change's own gate (a blocking message about its work);
 * - each open message is a comment on the pull request of the change it is about, listing its
 *   options; a 👍 on it is `confirm`, a 👎 `cancel`, a `/cupola <option>` comment any option;
 * - other comments are words; a pull request closed without a merge is a closed change.
 *
 * - what a person did is acknowledged with a 👀 on the comment, and a short comment says when the
 *   work moved on its own account (paused, resumed, both specs accepted, refused), so that a
 *   person who sees only the pull request is never left guessing.
 *
 * It keeps nothing: every run reads GitHub and the derived state and makes the first match the
 * second, so a missed or repeated run corrects itself. Its objects are found by looking (the
 * pull request of a branch, the comment carrying a message's marker).
 */

export const GITHUB = "github";

/** The host of one repository, and where its changes go. */
export interface GithubRepo {
  host: CodeHost;
  forum: Forum;
  /** The branch a change is merged into. */
  base(change: ChangeState, view: View): Promise<string> | string;
}

export interface GithubOptions {
  /** The repository a change names, or undefined when it is not on GitHub (no adapter there). */
  repo(slug: string): GithubRepo | undefined;
  /** The language of what people read (the project's configured language); English when absent or not provided. */
  language?: string;
  /**
   * The title of an epic, when the epic's document is at hand (the log has none: titles live in
   * documents). A failure or no answer is not an error: the release note names the id alone.
   */
  epicTitle?(work: string): Promise<string | undefined> | string | undefined;
  /** The specs the epic's document has, when it can be read: the log only knows the ones that started. */
  epicSpecs?(work: string): Promise<string[] | undefined> | string[] | undefined;
}

const workOfAbout = (about: About): string =>
  about.kind === "spec" ? about.work : about.kind === "work" ? about.id : "";

const workOf = (c: ChangeState): string => workOfAbout(c.about);

const label = (c: ChangeState): string =>
  c.about.kind === "spec" ? `${c.about.work}/${c.about.spec}` : workOf(c);

/** The message that is this change's own gate: it waits for the merge, so it does not make the change a draft. */
const ownGate = (c: ChangeState, m: OpenMessage) =>
  m.messageKind === "gate" && m.gate === c.gate && aboutKey(m.about) === aboutKey(c.about);

/**
 * Whether the pull request is a draft: a blocking message that is not a gate's is open for the
 * change's work (a question, a confirmation, a hold, a No-Go follow-up), whose answer comes
 * before anyone should merge. Another spec's own gate, and another spec's question, do not
 * hold this change.
 */
export function wantDraft(work: WorkView | undefined, c: ChangeState): boolean {
  return (
    work?.open.some(
      (m) =>
        m.blocking &&
        m.messageKind !== "gate" &&
        (m.about.kind === "work" || aboutKey(m.about) === aboutKey(c.about)),
    ) ?? false
  );
}

/** Title and description of a pull request, made from the gate and the work, never from a template. */
export function describeChange(
  c: ChangeState,
  base: string,
  gate: OpenMessage | undefined,
  draft = false,
  t: Texts = textsOf("en"),
) {
  const round = gate ? roundOfGate(gate.id) : undefined;
  const again = round !== undefined && round > 1 ? t.attempt(ordinal(round)) : "";
  const gateText = gate?.text;
  const title = `${c.gate} ${t.gateNames[c.gate]}: ${label(c)}${again}`;
  const body = [
    t.prLead(c.gate, t.gateNames[c.gate], label(c), base),
    ...(gateText ? ["", gateText] : []),
    "",
    t.prMerging,
    t.prReject,
    ...(draft ? [t.prDraft] : []),
    t.prOther,
    t.prConflict,
    "",
    ...t.prGlossary(c.gate),
  ].join("\n");
  return { title, body };
}

/**
 * What a merged change released, if it did: the epic that is done because this change was merged
 * as the last of its gates (G3, or the only spec's G2). A person who merged it sees nothing else
 * of that on GitHub. The first of the gate's changes carries the note.
 */
export function releasedBy(
  view: View,
  c: ChangeState,
): { epic: string; operations: string[]; specs: string[] } | undefined {
  const w = view.derived.works[workOf(c)];
  if (c.status !== "merged" || w?.kind !== "epic" || w.state !== "done") return undefined;
  const merged = Object.values(view.derived.changes).filter(
    (x) => workOf(x) === w.id && x.status === "merged",
  );
  const last = merged.some((x) => x.gate === "G3") ? "G3" : "G2";
  if (c.gate !== last || merged.find((x) => x.gate === last)?.change !== c.change) return undefined;
  const operations = Object.values(view.derived.works)
    .filter((o) => o.kind === "operation" && o.from !== undefined && epicOf(o.from) === w.id)
    .map((o) => o.id);
  return { epic: w.id, operations, specs: Object.keys(w.specs) };
}

/** The reasons of the refusals (No-Go) of a gate, by round: the reason given, or what its author said to the follow-up. */
function refusalsOf(view: View, c: ChangeState): { id: string; round: number; reason: string }[] {
  const slug = c.about.kind === "spec" ? `${c.about.work}-${c.about.spec}` : workOf(c);
  const prefix = `gate-${slug}-${c.gate.toLowerCase()}-`;
  const entries = Object.entries(view.derived.answers);
  const out: { id: string; round: number; reason: string }[] = [];
  entries.forEach(([id, a], at) => {
    if (!id.startsWith(prefix) || a.messageKind !== "gate" || a.option !== REJECT_OPTION) return;
    const followUp = entries
      .slice(at + 1)
      .find(
        ([, f]) => f.messageKind === "no-go-follow-up" && aboutKey(f.about) === aboutKey(c.about),
      );
    const reason = a.why?.trim() || followUp?.[1].why?.trim();
    const round = roundOfGate(id);
    if (reason && round !== undefined) out.push({ id, round, reason });
  });
  return out;
}

/** A short comment that says the work moved, said once (its key is its marker). */
interface Notice {
  key: string;
  text: string;
}

/**
 * The last spec of an epic with several specs was accepted: the change merged last says so,
 * until the release gate opens (then it is the AI's turn and a gate shows).
 */
function acceptedNotice(
  view: View,
  c: ChangeState,
  t: Texts,
  documented?: string[],
): Notice | undefined {
  const w = view.derived.works[workOf(c)];
  if (c.status !== "merged" || c.gate !== "G2" || c.about.kind !== "spec" || w?.kind !== "epic")
    return undefined;
  if (w.state === "done" || w.state === "stopped") return undefined;
  const specs = documented && documented.length > 0 ? documented : Object.keys(w.specs);
  if (specs.length < 2) return undefined;
  const changes = Object.values(view.derived.changes).filter((x) => workOf(x) === w.id);
  if (changes.some((x) => x.gate === "G3")) return undefined;
  const open = view.works.find((x) => x.work === w.id)?.open ?? [];
  if (open.some((m) => m.messageKind === "gate" && m.gate === "G3")) return undefined;
  const accepted = changes.filter(
    (x) => x.gate === "G2" && x.status === "merged" && x.about.kind === "spec",
  );
  const acceptedSpecs = new Set(accepted.map((x) => (x.about.kind === "spec" ? x.about.spec : "")));
  if (!specs.every((sp) => acceptedSpecs.has(sp))) return undefined;
  // The one merged last (when it was merged, then when it was opened) carries the note.
  const order = new Map(changes.map((x, i) => [x.change, i]));
  const latest = accepted.reduce((a, b) => {
    const [ma, mb] = [a.mergedAt ?? "", b.mergedAt ?? ""];
    return mb > ma || (mb === ma && (order.get(b.change) ?? 0) > (order.get(a.change) ?? 0))
      ? b
      : a;
  });
  if (latest.change !== c.change) return undefined;
  return { key: `accepted:${w.id}`, text: t.accepted(specs.length) };
}

/** The epic an operation's creation names: "the release of epic <id> (spec ...)" or "... of epic <id>". */
const epicOf = (from: string): string | undefined => /\bepic (\S+?)(?: \(|$)/.exec(from)?.[1];

/** A change, its repository and its pull request (when it has one) for the length of one run. */
interface Seen {
  change: ChangeState;
  repo: GithubRepo;
  pr?: Change;
  /** `<repo>#<number>`: what host IDs are made from. */
  key?: string;
}

export function githubAdapter(opts: GithubOptions): Adapter {
  const t = textsOf(opts.language);
  /**
   * Finished changes whose pull requests carried nothing left to close: not looked at again by
   * this process. Only a saving; a new process looks once more, and finds nothing to do.
   */
  const settled = new Set<string>();
  /** Comments already marked as read by this process (`<repo>#<number>/<comment>`): only a saving, the host is the truth. */
  const acked = new Set<string>();
  const accounts = new Map<GithubRepo, Promise<string | undefined>>();
  const accountOf = (repo: GithubRepo) => {
    let a = accounts.get(repo);
    if (!a) {
      a = Promise.resolve(repo.forum.account()).catch(() => undefined);
      accounts.set(repo, a);
    }
    return a;
  };

  /** Marks a comment read with a 👀, once: a failure is a warning, never more. */
  async function acknowledge(
    repo: GithubRepo,
    comment: HostComment,
    key: string,
    c: ChangeState,
    warnings: string[],
  ): Promise<void> {
    const mark = `${key}/${comment.id}`;
    if (acked.has(mark)) return;
    try {
      if ((comment.eyes ?? 0) > 0) {
        const me = await accountOf(repo);
        // Without knowing the account, a 👀 that is there is taken as ours.
        const mine =
          me === undefined ||
          (await repo.forum.reactions(comment.id)).some(
            (r) => r.content === EYES && r.author === me,
          );
        if (mine) {
          acked.add(mark);
          return;
        }
      }
      await repo.forum.addReaction(comment.id, EYES);
      acked.add(mark);
    } catch (error) {
      warnings.push(`${c.change}: could not mark a comment as read: ${(error as Error).message}`);
    }
  }

  /** Where a message is shown: its spec's change, or the work's latest, preferring one still open. */
  function targetOf(view: View, m: OpenMessage): ChangeState | undefined {
    const work = view.works.find((w) => w.open.some((o) => o.id === m.id));
    const changes = (work?.changes ?? []).filter(
      (c) => m.about.kind !== "spec" || aboutKey(c.about) === aboutKey(m.about),
    );
    return changes.findLast((c) => c.status === "open") ?? changes.at(-1);
  }

  const targetedChanges = (view: View): Set<string> =>
    new Set(view.works.flatMap((w) => w.open.flatMap((m) => targetOf(view, m)?.change ?? [])));

  /** Every change that may need looking at, with its pull request found (never made). */
  async function find(view: View, warnings: string[]): Promise<Seen[]> {
    const targets = targetedChanges(view);
    const out: Seen[] = [];
    for (const c of Object.values(view.derived.changes)) {
      const repo = opts.repo(c.repo);
      if (!repo) continue;
      if (c.status !== "open" && !targets.has(c.change) && settled.has(c.change)) continue;
      try {
        const found = await repo.host.findChange(c.ref);
        // A change that is open now cannot be a pull request already merged: a later gate of the
        // same work uses the same branch (G3 after G1), and its pull request is yet to be made.
        const pr = c.status === "open" && found?.state === "merged" ? undefined : found;
        out.push({
          change: c,
          repo,
          ...(pr ? { pr, key: `${c.repo}#${pr.number}` } : {}),
        });
      } catch (error) {
        warnings.push(`${c.change}: ${(error as Error).message}`);
      }
    }
    return out;
  }

  const open = (view: View, c: ChangeState) =>
    view.works.find((w) => w.work === workOf(c))?.open ?? [];

  /** The notices an open change's pull request should carry, from the derived state alone. */
  function noticesOf(
    view: View,
    c: ChangeState,
    showing: OpenMessage[],
    s: { flipped: boolean; has(key: string): boolean },
    documented?: string[],
  ): Notice[] {
    const out: Notice[] = [];
    const accepted = acceptedNotice(view, c, t, documented);
    if (accepted) out.push(accepted);
    if (c.status !== "open") return out;
    // (a) A hold took effect: its question is on this pull request.
    for (const m of showing)
      if (m.messageKind === "hold-question") out.push({ key: `held:${m.id}`, text: t.held });
    // (b) A hold was answered "go on" and the pull request is ready again.
    const w = view.derived.works[workOf(c)];
    if (
      w &&
      w.state !== "held" &&
      !wantDraft(
        view.works.find((x) => x.work === w.id),
        c,
      )
    )
      for (const [id, a] of Object.entries(view.derived.answers))
        if (
          a.messageKind === "hold-question" &&
          a.option === "go-on" &&
          workOfAbout(a.about) === w.id &&
          (s.flipped || s.has(`held:${id}`))
        )
          out.push({ key: `resumed:${id}`, text: t.resumed });
    // (d) A No-Go was read; unless the new attempt already says why, say it here.
    const last = refusalsOf(view, c).at(-1);
    if (last) {
      const next = open(view, c).find(
        (m) => ownGate(c, m) && (roundOfGate(m.id) ?? 0) > last.round,
      );
      if (!next?.text.includes(last.reason))
        out.push({ key: `refused:${last.id}`, text: t.refused(last.reason) });
    }
    return out;
  }

  return {
    name: GITHUB,

    declares: () => ({ choices: true, closes: true }),

    async ingest(view) {
      const warnings: string[] = [];
      const inbound: Inbound[] = [];
      const targeted = targetedChanges(view);
      for (const s of await find(view, warnings)) {
        const { change: c, repo, pr, key } = s;
        if (!pr || !key) continue;
        if (c.status !== "open" && !targeted.has(c.change)) continue;
        try {
          // A pull request closed without a merge. A merge is git's to tell (the CLI reads it).
          if (c.status === "open" && pr.state === "closed") {
            const by = await repo.forum.closedBy(pr.number);
            if (by) inbound.push({ kind: "closed", change: c.change, by, hostId: `${key}/closed` });
          }
          const comments = await repo.forum.comments(pr.number);
          // The messages whose comments are on this pull request, which commands may answer.
          const here = open(view, c).filter((m) => {
            const t = targetOf(view, m);
            return t?.change === c.change;
          });
          for (const comment of comments) {
            if (isOwn(comment.body)) {
              const id = messageOf(comment.body);
              const m = here.find((x) => x.id === id);
              if (m && !isClosed(comment.body)) {
                // A 👍 or 👎 is read: the comment it is on says so with a 👀.
                const before = inbound.length;
                await reactionsOn(repo, comment, m, key, inbound);
                if (inbound.length > before) await acknowledge(repo, comment, key, c, warnings);
              }
              continue;
            }
            if (comment.bot) continue;
            inbound.push(commentInput(comment, c, here, key));
            await acknowledge(repo, comment, key, c, warnings);
          }
        } catch (error) {
          warnings.push(`${c.change}: ${(error as Error).message}`);
        }
      }
      return { inbound, warnings };
    },

    async reconcile(view) {
      const warnings: string[] = [];
      const seen = await find(view, warnings);
      /** Changes whose pull request was made ready again by this run. */
      const flipped = new Set<string>();
      /** Open changes that already have a warning of their own. */
      const warned = new Set<string>(
        warnings.map((w) => w.split(":")[0] ?? "").filter((x) => x !== ""),
      );
      for (const s of seen) {
        const { change: c, repo } = s;
        const work = view.works.find((w) => w.work === workOf(c));
        try {
          // 1. Every open change has a pull request, a draft exactly while a person is wanted.
          if (c.status === "open") {
            const draft = wantDraft(work, c);
            if (!s.pr) {
              const base = await repo.base(c, view);
              const gate = open(view, c).find((m) => ownGate(c, m));
              const { title, body } = describeChange(c, base, gate, draft, t);
              try {
                s.pr = await repo.host.openChange({ branch: c.ref, base, title, body, draft });
              } catch (error) {
                // One already exists for the branch (made by someone, or by an earlier run that
                // did not finish): that is what was wanted.
                if (!/already exists/i.test((error as Error).message)) throw error;
                const existing = await repo.host.findChange(c.ref);
                if (existing?.state !== "open") throw error;
                s.pr = existing;
              }
              s.key = `${c.repo}#${s.pr.number}`;
            }
            if (s.pr.state === "open" && s.pr.draft !== draft) {
              await (draft ? repo.host.markDraft(s.pr.number) : repo.host.markReady(s.pr.number));
              if (s.pr.draft && !draft) flipped.add(c.change);
              s.pr = { ...s.pr, draft };
            }
          }
        } catch (error) {
          warned.add(c.change);
          warnings.push(
            `${c.change}: could not open or update the pull request of ${c.ref}: ${(error as Error).message}`,
          );
        }
      }
      // An open change that still has no pull request is never silent.
      for (const c of Object.values(view.derived.changes)) {
        if (c.status !== "open" || !opts.repo(c.repo) || warned.has(c.change)) continue;
        if (!seen.some((s) => s.change.change === c.change && s.pr))
          warnings.push(t.noPullRequest(c.change, c.ref));
      }
      // 2. Every open message is shown on its change; what is no longer open says so.
      const targeted = new Map<string, OpenMessage[]>();
      for (const w of view.works)
        for (const m of w.open) {
          const target = targetOf(view, m);
          if (target) targeted.set(target.change, [...(targeted.get(target.change) ?? []), m]);
        }
      for (const s of seen) {
        const { change: c, repo, pr } = s;
        if (!pr) continue;
        const showing = targeted.get(c.change) ?? [];
        if (c.status !== "open" && showing.length === 0 && settled.has(c.change)) continue;
        try {
          const comments = await repo.forum.comments(pr.number);
          const ours = new Map<string, HostComment>();
          for (const comment of comments) {
            const id = isOwn(comment.body) ? messageOf(comment.body) : undefined;
            if (id && !ours.has(id)) ours.set(id, comment);
          }
          // 2a. What happened to the work, said before the messages it leads to.
          const documented =
            c.status === "merged" && c.about.kind === "spec"
              ? await (async () => opts.epicSpecs?.(workOf(c)))().catch(() => undefined)
              : undefined;
          for (const n of noticesOf(
            view,
            c,
            showing,
            {
              flipped: flipped.has(c.change),
              has: (key) => comments.some((x) => isNotice(x.body, key)),
            },
            documented,
          )) {
            // A pull request that was closed or merged is told nothing of what is yet to come.
            if (c.status === "open" && pr.state !== "open") continue;
            if (comments.some((x) => isNotice(x.body, n.key))) continue;
            await repo.forum.post(pr.number, renderNotice(n.key, n.text));
          }
          for (const m of showing) {
            const body = renderMessage(m, t);
            const there = ours.get(m.id);
            if (!there) await repo.forum.post(pr.number, body);
            else if (!isClosed(there.body) && there.body.trim() !== body.trim())
              await repo.forum.edit(there.id, body);
          }
          let left = false;
          for (const [id, comment] of ours) {
            if (isClosed(comment.body) || showing.some((m) => m.id === id)) continue;
            // Not open, and not a message of ours that is still to be shown elsewhere.
            if (!view.derived.closedMessages.includes(id)) {
              left = true;
              continue;
            }
            const a = view.derived.answers[id];
            await repo.forum.edit(
              comment.id,
              renderClosed(
                id,
                comment.body,
                a
                  ? { option: a.option, by: a.by.kind === "person" ? a.by.id : t.theAi }
                  : undefined,
                t,
              ),
            );
          }
          // 3. The change whose merge released an epic says so, once.
          const released = releasedBy(view, c);
          if (released && !comments.some((x) => isReleaseNote(x.body, released.epic))) {
            const title = await (async () => opts.epicTitle?.(released.epic))().catch(
              () => undefined,
            );
            await repo.forum.post(
              pr.number,
              renderReleased(
                released.epic,
                `${c.gate} ${t.gateNames[c.gate]}`,
                released.operations,
                {
                  title,
                  specs: released.specs,
                  texts: t,
                },
              ),
            );
          }
          if (c.status !== "open" && showing.length === 0 && !left) settled.add(c.change);
        } catch (error) {
          warnings.push(`${c.change}: ${(error as Error).message}`);
        }
      }
      return { warnings };
    },
  };
}

/** A person's 👍 or 👎 on a message's comment: the choice `confirm` or `cancel`, if the message has it. */
async function reactionsOn(
  repo: GithubRepo,
  comment: HostComment,
  m: OpenMessage,
  key: string,
  out: Inbound[],
): Promise<void> {
  for (const r of await repo.forum.reactions(comment.id)) {
    if (r.bot) continue;
    const option = r.content === THUMBS_UP ? "confirm" : r.content === THUMBS_DOWN ? "cancel" : "";
    if (option === "" || !m.options.some((o) => o.key === option)) continue;
    out.push({
      kind: "choice",
      message: m.id,
      option,
      author: r.author,
      hostId: `${key}/comment/${comment.id}/reaction/${r.id}`,
    });
  }
}

/**
 * A comment of a person's: a command that names an option of a message shown on this pull
 * request is a choice (and, if it cannot count, still words); anything else is words.
 */
function commentInput(
  comment: HostComment,
  c: ChangeState,
  here: OpenMessage[],
  key: string,
): Inbound {
  const hostId = `${key}/comment/${comment.id}`;
  const words: Inbound = {
    kind: "words",
    about: c.about,
    author: comment.author,
    text: comment.body,
    hostId,
  };
  const cmd = parseCommand(comment.body);
  if (!cmd) return words;
  const [first = "", second] = cmd.head;
  const named = here.find((m) => m.id === first);
  const option = named ? second : first;
  const reason = (named ? cmd.rest : [second, cmd.rest].filter(Boolean).join(" ")).trim();
  const message = named ?? here.find((m) => m.options.some((o) => o.key === option));
  if (!message || !option || !message.options.some((o) => o.key === option)) return words;
  return {
    kind: "choice",
    message: message.id,
    option,
    author: comment.author,
    hostId,
    ...(reason ? { why: reason } : {}),
    asWords: comment.body,
  };
}

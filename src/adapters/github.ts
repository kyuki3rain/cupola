import type { ChangeState, OpenMessage } from "../core/derive.js";
import { aboutKey } from "../core/events.js";
import { ordinal, roundOfGate } from "../core/gates.js";
import type { Adapter, Inbound, View, WorkView } from "../core/sync.js";
import type { Change, CodeHost } from "../host/host.js";
import type { Forum, HostComment } from "./github-forum.js";
import {
  isClosed,
  isOwn,
  isReleaseNote,
  messageOf,
  parseCommand,
  renderClosed,
  renderMessage,
  renderReleased,
  THUMBS_DOWN,
  THUMBS_UP,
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
}

const GATE_NAMES = { G1: "start", G2: "acceptance", G3: "release" } as const;

const workOf = (c: ChangeState): string =>
  c.about.kind === "spec" ? c.about.work : c.about.kind === "work" ? c.about.id : "";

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
) {
  const round = gate ? roundOfGate(gate.id) : undefined;
  const again = round !== undefined && round > 1 ? ` (${ordinal(round)} attempt)` : "";
  const gateText = gate?.text;
  const title = `${c.gate} ${GATE_NAMES[c.gate]}: ${label(c)}${again}`;
  const body = [
    `**${c.gate} (${GATE_NAMES[c.gate]})** of \`${label(c)}\`: merge this pull request into \`${base}\` to accept it.`,
    ...(gateText ? ["", gateText] : []),
    "",
    "- Merging answers the gate. Approving the pull request does not.",
    "- To answer No-Go, comment `/cupola reject <what was wrong, and where to restart>`.",
    ...(draft
      ? [
          "- It is a draft because Cupola waits for a person about something else (see the comments); it is made ready once that is answered.",
        ]
      : []),
    "- Any other comment is read by the AI.",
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
): { epic: string; operations: string[] } | undefined {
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
  return { epic: w.id, operations };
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
  /**
   * Finished changes whose pull requests carried nothing left to close: not looked at again by
   * this process. Only a saving; a new process looks once more, and finds nothing to do.
   */
  const settled = new Set<string>();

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
              if (m && !isClosed(comment.body)) await reactionsOn(repo, comment, m, key, inbound);
              continue;
            }
            if (comment.bot) continue;
            inbound.push(commentInput(comment, c, here, key));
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
              const { title, body } = describeChange(c, base, gate, draft);
              s.pr = await repo.host.openChange({ branch: c.ref, base, title, body, draft });
              s.key = `${c.repo}#${s.pr.number}`;
            } else if (s.pr.state === "open" && s.pr.draft !== draft) {
              await (draft ? repo.host.markDraft(s.pr.number) : repo.host.markReady(s.pr.number));
            }
          }
        } catch (error) {
          warnings.push(`${c.change}: ${(error as Error).message}`);
        }
      }
      // 2. Every open message is shown on its change; what is no longer open says so.
      const targeted = new Map<string, OpenMessage[]>();
      for (const w of view.works)
        for (const m of w.open) {
          const t = targetOf(view, m);
          if (t) targeted.set(t.change, [...(targeted.get(t.change) ?? []), m]);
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
          for (const m of showing) {
            const body = renderMessage(m);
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
                  ? { option: a.option, by: a.by.kind === "person" ? a.by.id : "the AI" }
                  : undefined,
              ),
            );
          }
          // 3. The change whose merge released an epic says so, once.
          const released = releasedBy(view, c);
          if (released && !comments.some((x) => isReleaseNote(x.body, released.epic)))
            await repo.forum.post(
              pr.number,
              renderReleased(released.epic, `${c.gate} ${GATE_NAMES[c.gate]}`, released.operations),
            );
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

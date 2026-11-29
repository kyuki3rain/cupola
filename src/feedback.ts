import type { Author, Feedback } from "./host/host.js";
import { type Trust, trustedBy } from "./trust.js";

/**
 * Feedback on a change, as the work reads it (the host's adapter says what
 * it is on the host): whose remarks count, and when a person has sent the
 * change back by leaving feedback on it.
 */

/** Whether a remark's author is the reviewer asked for: a login, or `copilot` (a bot account). */
export function byReviewer(r: Author, reviewer: string): boolean {
  return reviewer === "copilot"
    ? r.bot && /copilot/i.test(r.author)
    : r.author.toLowerCase() === reviewer.toLowerCase();
}

/**
 * Whether what someone wrote may steer the work: the configured reviewer's, or
 * that of someone the configuration trusts. Anyone else's is counted, never
 * acted on.
 */
export function trusted(r: Author, reviewer: string, trust: Trust): boolean {
  return trustedBy(trust, r) || byReviewer(r, reviewer);
}

/**
 * Open feedback a person left that Cupola has not answered yet: its latest
 * remark that counts is by someone trusted other than the reviewer. On a
 * change at its gate, this is the human sending it back.
 */
export function fromPeople(items: Feedback[], reviewer: string, trust: Trust): Feedback[] {
  const ok = (a: Author) => trusted(a, reviewer, trust);
  return items.filter((f) => {
    if (!f.open || f.answered) return false;
    const last = [f, ...f.replies].filter(ok).at(-1);
    return last !== undefined && !byReviewer(last, reviewer);
  });
}

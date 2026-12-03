import type { Author } from "./host/host.js";
import { type Trust, trustedBy } from "./trust.js";

/**
 * Whose remarks on a change count: the configured reviewer's (the review
 * phase's findings) and those of people the configuration trusts (their
 * reactions at a gate).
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

/**
 * Whose words may steer the work (configuration `trust`): someone whose
 * association with the repository is listed (by default, who can write to
 * it), or a listed login. What anyone else writes is kept as information,
 * never acted on.
 */

export const ASSOCIATIONS = ["OWNER", "MEMBER", "COLLABORATOR", "CONTRIBUTOR"] as const;

export type Association = (typeof ASSOCIATIONS)[number];

export interface Trust {
  associations: Association[];
  logins: string[];
}

export const DEFAULT_ASSOCIATIONS: Association[] = ["OWNER", "MEMBER", "COLLABORATOR"];

export const DEFAULT_TRUST: Trust = { associations: DEFAULT_ASSOCIATIONS, logins: [] };

export function trustedBy(trust: Trust, who: { author: string; association: string }): boolean {
  return (
    (trust.associations as string[]).includes(who.association) ||
    trust.logins.some((l) => l.toLowerCase() === who.author.toLowerCase())
  );
}

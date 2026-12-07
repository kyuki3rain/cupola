import { ConfigError, loadConfig } from "../config.js";
import type { DeriveInput } from "./derive.js";

/**
 * Whose words and choices count (docs/model.md, "Adapters": decided at
 * derivation, so changing the settings needs no re-ingesting). The
 * configuration's `trust` is the same as the old method's; here only its
 * `logins` can be judged, because a person in a session has no association
 * with a repository to look up (that comes with a host adapter).
 *
 * - `CUPOLA_TRUSTED` (comma separated) overrides everything: for tests, and for a
 *   person who wants to try a setting without editing the configuration.
 * - Otherwise `trust.logins` of `.cupola/config.json`, when it lists any.
 * - Otherwise everyone: in a local session the person is whoever is at the
 *   keyboard, and nothing restricts them yet.
 */
export function trustFrom(
  env: NodeJS.ProcessEnv | undefined,
  logins: readonly string[] = [],
): DeriveInput["trusted"] {
  const fromEnv = env?.CUPOLA_TRUSTED?.split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const list = fromEnv !== undefined && fromEnv.length > 0 ? fromEnv : [...logins];
  if (list.length === 0) return () => true;
  const known = new Set(list.map((l) => l.toLowerCase()));
  return (person) => known.has(person.toLowerCase());
}

/** The trust of the project at `root`: its configuration's logins, unless the environment overrides. */
export async function trustAt(
  root: string,
  env: NodeJS.ProcessEnv | undefined,
): Promise<DeriveInput["trusted"]> {
  try {
    return trustFrom(env, (await loadConfig(root)).trust.logins);
  } catch (error) {
    // No configuration is no restriction; an invalid one is an error, never read as none.
    if (
      error instanceof ConfigError &&
      error.problems.length === 0 &&
      /not found/.test(error.message)
    )
      return trustFrom(env);
    throw error;
  }
}

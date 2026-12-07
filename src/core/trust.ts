import type { DeriveInput } from "./derive.js";

/**
 * Whose words and choices count. Stage 1 has no configuration of it: the
 * people in `CUPOLA_TRUSTED` (comma separated), or everyone when it is unset.
 */
export function trustFrom(env: NodeJS.ProcessEnv | undefined): DeriveInput["trusted"] {
  const list = env?.CUPOLA_TRUSTED?.split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return list === undefined || list.length === 0 ? () => true : (person) => list.includes(person);
}

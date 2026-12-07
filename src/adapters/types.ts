/**
 * What an adapter is, in Cupola's abstract terms (docs/model.md, "Adapters"). The language
 * lives with the sync point in src/core/sync.ts, because the core defines it and must never
 * import an adapter; adapters import it from here.
 */
export type {
  Adapter,
  AdapterRun,
  Declares,
  Inbound,
  Report,
  View,
  WorkView,
} from "../core/sync.js";

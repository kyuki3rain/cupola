import type { Adapter } from "../core/sync.js";
import type { Tracker } from "../tracker/tracker.js";

/**
 * The tracker as an adapter: it reads what a person marked on a case there (ready or not), so that
 * the log has it as their act. It presents nothing: the case commands write the tracker themselves.
 */
export function trackerAdapter(name: string, tracker: Tracker): Adapter {
  return {
    name,
    declares: () => ({ choices: false, closes: false }),
    async ingest(view) {
      if (!tracker.readiness) return { warnings: [], inbound: [] };
      const open = Object.values(view.derived.cases)
        .filter((c) => c.state === "open")
        .map((c) => ({ id: c.id, ready: c.ready }));
      if (open.length === 0) return { warnings: [], inbound: [] };
      const marks = await tracker.readiness(open);
      return {
        warnings: [],
        inbound: marks.map((m) => ({
          kind: "ready" as const,
          case: m.id,
          ready: m.ready,
          by: m.by,
          ...(m.association ? { association: m.association } : {}),
          hostId: m.hostId,
        })),
      };
    },
    reconcile: async () => ({ warnings: [] }),
  };
}

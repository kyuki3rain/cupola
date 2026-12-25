import type { EpicRef } from "./core/epic.ts";
import { type Event, parseEvent, renderEvent } from "./core/flow.ts";
import { addToRecord, git, recordTip } from "./git.ts";

/**
 * The record of an epic, one file an event, on a ref of its own (refs/cupola/<epic>): where an epic
 * stands is read from these files and git, and is written nowhere else. Fetch first.
 */
export async function readLog(root: string, epic: EpicRef): Promise<Event[]> {
  const at = await recordTip(root, epic.id);
  if (!at) return [];
  const names = (await git(root, ["ls-tree", "--name-only", at])).split("\n");
  return Promise.all(
    names
      .filter((f) => f.endsWith(".yaml"))
      .map(async (f) => parseEvent(await git(root, ["show", `${at}:${f}`]))),
  );
}

/** Adds events to the record, leaving out any that are there already. */
export async function writeLog(root: string, epic: EpicRef, events: Event[]): Promise<void> {
  if (events.length === 0) return;
  const kinds = [...new Set(events.map((e) => e.kind))].join(", ");
  await addToRecord(root, epic.id, `cupola: ${kinds}`, (have) =>
    events
      .filter((e) => !have.some((h) => h.endsWith(`-${e.ref}.yaml`)))
      .map((e) => ({
        path: `${e.at.replace(/[:.]/g, "-")}-${e.ref}.yaml`,
        content: renderEvent(e),
      })),
  );
}

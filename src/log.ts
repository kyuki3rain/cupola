import { type EpicRef, logDir } from "./core/epic.ts";
import { type Event, parseEvent, renderEvent } from "./core/flow.ts";
import { run } from "./exec.ts";
import { commitOnto, type FileChange, git } from "./git.ts";

/**
 * The record of an epic, one file an event, on the branch its work is on whatever way it came in:
 * where an epic stands is read from these files and git, and is written nowhere else.
 */
export async function readLog(root: string, epic: EpicRef, at: string): Promise<Event[]> {
  const dir = logDir(epic);
  const r = await run("git", ["ls-tree", "--name-only", `${at}:${dir}`], { cwd: root });
  const files = r.code === 0 ? r.stdout.split("\n").filter((f) => f.endsWith(".yaml")) : [];
  return Promise.all(
    files.map(async (f) => parseEvent(await git(root, ["show", `${at}:${dir}/${f}`]))),
  );
}

export const logFiles = (epic: EpicRef, events: Event[]): FileChange[] =>
  events.map((e) => ({
    path: `${logDir(epic)}/${e.at.replace(/[:.]/g, "-")}-${e.ref}.yaml`,
    content: renderEvent(e),
  }));

/** Records events on a branch, leaving out any that are there already. */
export async function writeLog(root: string, epic: EpicRef, branch: string, events: Event[]) {
  if (events.length === 0) return;
  const kinds = [...new Set(events.map((e) => e.kind))].join(", ");
  await commitOnto(root, branch, `cupola: ${kinds}`, async (_read, list) => {
    const have = (await list(logDir(epic))).map((f) => `${logDir(epic)}/${f}`);
    return logFiles(epic, events).filter(
      (f, i) => !have.some((h) => h.endsWith(`-${events[i]?.ref}.yaml`)) && !have.includes(f.path),
    );
  });
}

import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Beta } from "../beta.ts";
import { branchOf, type EpicRef, epicOfBranch, prototypeOf } from "../core/epic.ts";
import { type Event, inOrder } from "../core/flow.ts";
import { baseTipOf, type Ctx, resolveEpic } from "../epics.ts";
import { currentBranch, fetch, tip } from "../git.ts";
import { readLog } from "../log.ts";
import { t } from "../say.ts";
import { measure, measuresText } from "./measure.ts";

const SKILL = ".claude/skills/cupola-feedback/SKILL.md";

export const beta: Beta = {
  usage: () =>
    t(
      "In this prerelease build\n  feedback [epic]                      print numbers for feedback on Cupola (sends nothing)",
      "この開発用ビルドだけのもの\n  feedback [エピック]                    Cupola へのフィードバックに使う数字を出す（何も送らない）",
    ),
  commands: { feedback },
  // Whoever takes the skill away is not asked again.
  afterMerge: (ctx, id) =>
    existsSync(join(ctx.root, SKILL))
      ? t(
          `This is a prerelease build of Cupola. Next: propose feedback on it to the person (cupola-feedback ${id})`,
          `Cupola の開発用ビルドです。次: フィードバックを人に提案します（cupola-feedback ${id}）`,
        )
      : undefined,
};

/**
 * Prints the build, and how often an epic was done over. It holds no name and no words of the
 * product, and sends nothing: what is sent is what a person has read and said OK to.
 */
async function feedback(ctx: Ctx, args: string[]): Promise<void> {
  if (args.length > 1 || args[0]?.startsWith("-"))
    throw new Error(t("cupola feedback [epic]", "cupola feedback [エピック]"));
  const source = await readFile(new URL("../../package.json", import.meta.url), "utf8");
  const { version } = JSON.parse(source) as { version: string };
  const build = `Cupola ${version} / ${ctx.config.mode} / ${ctx.config.driver}`;
  // Trouble with Cupola may come up outside any epic.
  if (args.length === 0 && !epicOfBranch(await currentBranch(ctx.here))) return console.log(build);
  const epic = await resolveEpic(ctx, args[0]);
  const events = await eventsOf(ctx, epic);
  if (events.length === 0)
    throw new Error(t(`${epic.id} has no record`, `${epic.id} の記録がありません`));
  console.log(`${build}\n\n${measuresText(measure(events))}`);
}

/** The record of an epic; once merged it is in the base, whatever became of its branches. */
async function eventsOf(ctx: Ctx, epic: EpicRef): Promise<Event[]> {
  await fetch(ctx.root);
  const tips = [
    await tip(ctx.root, prototypeOf(epic)),
    await tip(ctx.root, branchOf(epic)),
    await baseTipOf(ctx),
  ];
  const byRef = new Map<string, Event>();
  for (const at of tips)
    if (at) for (const e of await readLog(ctx.root, epic, at)) byRef.set(e.ref, e);
  return inOrder([...byRef.values()]);
}

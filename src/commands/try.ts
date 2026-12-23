import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describeDuration } from "../config.ts";
import { briefFile, scenariosFile } from "../core/epic.ts";
import { describeQuestion, openQuestions } from "../core/flow.ts";
import { parseScenarios } from "../core/scenario.ts";
import { handledSince } from "../core/status.ts";
import { type Ctx, configAt, factsOf, resolveEpic, workAt, workplaceOf } from "../epics.ts";
import { catchUp, currentBranch, git, isClean } from "../git.ts";
import { startServer } from "../runner/process.ts";

/**
 * Stands the epic up for a person to touch: the checkout the command is run in, or with an epic
 * named, wherever its work is now. The prototype stays in its own worktree to compare with.
 */
export async function tryCommand(
  ctx: Ctx,
  epicArg: string | undefined,
  port: number | undefined,
  limitMs: number | undefined,
): Promise<number> {
  const epic = await resolveEpic(ctx, epicArg);
  const f = await factsOf(ctx, epic);
  const wt = epicArg === undefined ? ctx.here : await workplaceOf(ctx, f);
  if (epicArg !== undefined) await catchUp(wt);
  const current = (await currentBranch(wt)) === f.branch;
  const config = await configAt(ctx, wt);
  const scenarios = parseScenarios(
    await readFile(join(wt, scenariosFile(epic)), "utf8").catch(() => ""),
  );
  const version =
    current && (await isClean(wt))
      ? await workAt(ctx.root, epic, await git(wt, ["rev-parse", "HEAD"]))
      : undefined;
  const { state } = f;
  const handled = handledSince(f.events);
  const open = openQuestions(state);
  const answers = [
    `伝えたいことは cupola review ${epic.id} -c "…" [--scenario N]、直してほしいときは -r を付けます`,
    version === undefined
      ? "未コミットの変更があるので、まだ合意できる版ではありません"
      : state.offered === version
        ? `これでよければ cupola review ${epic.id} -a ${version.slice(0, 7)}`
        : "まだ作っている途中で、合意を求める版ではありません",
  ];
  const lines = [
    `エピック ${epic.id}（ワークツリー: ${wt}）`,
    `ブリーフ: ${wt}/${briefFile(epic)}`,
    "シナリオ:",
    ...scenarios.map((s) => `  ${s.number}. ${s.name}`),
    ...(open.length === 0 ? [] : ["答えてほしい問い:", ...open.map(describeQuestion)]),
    ...(handled.length === 0
      ? []
      : ["前の版への言葉をどうしたか:", ...handled.map((t) => `  - ${t}`)]),
    ...(current ? answers : ["いまの作業の場所ではありません（見比べる用）"]),
  ];
  if (config.driver === "stdio") {
    // A home of its own, as each example gets, so touching it never reaches real data.
    const home = await mkdtemp(join(tmpdir(), "cupola-try-"));
    const command = `cd ${wt} && HOME=${home} ${config.try ?? config.start} <引数>`;
    console.log([...lines, "", `動かし方: ${command}`].join("\n"));
    return 0;
  }
  const server = await startServer(config.try ?? config.start, wt, {
    inherit: true,
    ...(port === undefined ? {} : { port }),
    timeoutMs: 60000,
  });
  const until = limitMs === undefined ? "" : `。${describeDuration(limitMs)} で自分で止まります`;
  console.log(
    [...lines, "", `${server.url} で動いています（Ctrl-C で止まります${until}）`].join("\n"),
  );
  const asked = new Promise<true>((resolve) => {
    process.once("SIGINT", () => resolve(true));
    process.once("SIGTERM", () => resolve(true));
  });
  if (await Promise.race([asked, server.ended.then(() => false)])) {
    await server.stop();
    console.log("止めました");
    return 0;
  }
  console.error("cupola: 立てたものが自分で終わりました。もう一度 cupola try で立ててください");
  return 1;
}

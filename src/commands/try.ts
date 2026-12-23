import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describeDuration } from "../config.ts";
import { briefFile, scenariosFile } from "../core/epic.ts";
import { parseScenarios } from "../core/scenario.ts";
import {
  type Ctx,
  changesTitle,
  configAt,
  documentChanges,
  factsOf,
  resolveEpic,
  workAt,
  workplaceOf,
} from "../epics.ts";
import { currentBranch, git, isClean } from "../git.ts";
import { startServer } from "../runner/process.ts";

/**
 * Stands the epic up for a person to touch: the checkout the command is run in, or with an epic
 * named, wherever its work is now. The approved prototype stays in its own worktree to compare with.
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
  const current = (await currentBranch(wt)) === f.branch;
  const config = await configAt(ctx, wt);
  const scenarios = parseScenarios(
    await readFile(join(wt, scenariosFile(epic)), "utf8").catch(() => ""),
  );
  const changes = current ? await documentChanges(ctx, f) : [];
  const version =
    current && (await isClean(wt))
      ? (await workAt(ctx.root, epic, await git(wt, ["rev-parse", "HEAD"]))).slice(0, 7)
      : undefined;
  const answers = [
    `指摘は cupola review ${epic.id} -c "…" [--scenario N]、直してほしいときは -r で閉じます`,
    version
      ? `これでよければ cupola review ${epic.id} -a ${version}`
      : "未コミットの変更があるので、まだ approve できる版ではありません",
  ];
  const lines = [
    `エピック ${epic.id}（ワークツリー: ${wt}）`,
    `ブリーフ: ${wt}/${briefFile(epic)}`,
    "シナリオ:",
    ...scenarios.map((s) => `  ${s.number}. ${s.name}`),
    ...(changes.length === 0
      ? []
      : [`${changesTitle(f)}:`, ...changes.map((c) => `  ${c.text}（${c.id}）`)]),
    ...(current
      ? answers
      : ["合意したときのプロトタイプです（見比べる用。レビューは終わっています）"]),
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

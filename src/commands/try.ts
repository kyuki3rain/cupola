import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { briefFile } from "../core/epic.ts";
import { type Ctx, configAt, factsOf, resolveEpic, scenariosAt, worktreeOf } from "../epics.ts";
import { startServer } from "../runner/process.ts";

/** Stands the epic's prototype up from its own worktree, for a person to touch. */
export async function tryCommand(ctx: Ctx, epicArg: string | undefined, port: number | undefined) {
  const epic = await resolveEpic(ctx, epicArg);
  const f = await factsOf(ctx, epic);
  const wt = await worktreeOf(ctx, epic);
  const config = await configAt(ctx, wt);
  const scenarios = await scenariosAt(ctx, f);
  const lines = [
    `エピック ${epic.id}（ワークツリー: ${wt}）`,
    `ブリーフ: ${wt}/${briefFile(epic)}`,
    "シナリオ:",
    ...scenarios.map((s) => `  ${s.number}. ${s.name}`),
    `指摘は cupola review ${epic.id} --comment "…" [--scenario N]、閉じるのは --approve か --request-changes`,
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
  console.log([...lines, "", `${server.url} で動いています（Ctrl-C で止まります）`].join("\n"));
  await new Promise<void>((resolve) => {
    process.once("SIGINT", resolve);
    process.once("SIGTERM", resolve);
  });
  await server.stop();
  return 0;
}

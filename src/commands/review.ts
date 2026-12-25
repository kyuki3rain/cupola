import type { Said } from "../core/flow.ts";
import { type Ctx, perform, resolveEpic, scenariosAt, syncedFacts } from "../epics.ts";
import { t } from "../say.ts";
import { sortCommand } from "./steps.ts";

export interface ReviewArgs {
  epic: string | undefined;
  comment: string | undefined;
  scenario: number | undefined;
  /** The version the person touched, as `cupola status` told it. */
  approve: string | undefined;
  requestChanges: boolean;
  /** Words said in the conversation can be sorted at once: where to, and what will be done. */
  sort?: string | undefined;
  what?: string | undefined;
}

/**
 * Records what a person says about the version they touched, word for word: a comment, a request for
 * changes, or an approve, which names the version and holds only while that is still the newest.
 */
export async function reviewCommand(ctx: Ctx, a: ReviewArgs): Promise<void> {
  if (a.approve !== undefined && a.requestChanges)
    throw new Error(
      t(
        "Give either --approve or --request-changes",
        "--approve と --request-changes はどちらか一つです",
      ),
    );
  const text = a.comment ?? "";
  if (a.approve === undefined && !a.requestChanges && text.trim() === "")
    throw new Error(
      t(
        'cupola review --comment "…", or --approve <version> / --request-changes',
        'cupola review --comment "…" か --approve <バージョン> / --request-changes',
      ),
    );
  if (a.approve !== undefined && !/^[0-9a-f]{7,40}$/.test(a.approve))
    throw new Error(
      t(
        `A version is the 7 or more letters and digits cupola status tells: ${a.approve}`,
        `バージョンは cupola status が出す 7 桁以上の英数字です: ${a.approve}`,
      ),
    );
  if ((a.sort === undefined) !== (a.what === undefined))
    throw new Error(
      t(
        '--sort <stage> and --do "<what you will do>" go together',
        '--sort <ステージ> と --do "<どうするか>" は一緒に使います',
      ),
    );
  const f = await syncedFacts(ctx, await resolveEpic(ctx, a.epic));
  if (!f.sealed)
    throw new Error(
      t(`${f.epic.id} is not an epic yet`, `${f.epic.id} はまだエピックになっていません`),
    );
  if (a.scenario !== undefined && !(await scenariosAt(ctx, f)).some((s) => s.number === a.scenario))
    throw new Error(t(`There is no scenario ${a.scenario}`, `シナリオ ${a.scenario} はありません`));
  const about = { text, ...(a.scenario === undefined ? {} : { scenario: a.scenario }) };
  const said: Said =
    a.approve !== undefined
      ? {
          kind: "approve",
          version: f.head.startsWith(a.approve) ? f.head : a.approve,
          ...about,
        }
      : { kind: a.requestChanges ? "request-changes" : "comment", ...about };
  await perform(ctx, f, said);
  const done = {
    comment: t("the comment is recorded", "コメントを記録しました"),
    approve:
      f.state.stage === "use-case"
        ? t("the use cases are agreed on", "ユースケースに合意しました")
        : t("the finish is agreed on", "仕上がりに合意しました"),
    "request-changes": t("changes are asked for", "直しを頼みました"),
    answer: "",
  };
  console.log(`${f.epic.id}: ${done[said.kind]}`);
  // Counted as one: with other words waiting it stops there, since those have to be read too.
  if (a.sort !== undefined) await sortCommand(ctx, f.epic.id, a.sort, 1, a.what, false);
}

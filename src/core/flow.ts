import { parse, stringify } from "yaml";
import { t } from "../say.ts";

/**
 * The flow of one epic, by the events in its log alone: `stateOf` folds them, `refusal` says why
 * one more would not be taken. What this must do is written in .ael/stages.k and .ael/review.k and
 * modelled in .quintael/models; the test cases made from those are played against it.
 */

/** The three agreements, in order. */
export const STAGES = ["use-case", "behavior", "finish"] as const;
export type Stage = (typeof STAGES)[number];

/** The branch the work is on: the prototype's in the use-case stage, the epic's from then on. */
export type Place = "prototype" | "epic";

interface Recorded {
  by: string;
  at: string;
  /** Its id where it came from, so that it is taken in once. */
  ref: string;
}
/** What a person says. Its words are kept as they are, and sorted before the epic moves on. */
export type Said =
  | { kind: "comment"; text: string; scenario?: number }
  | { kind: "request-changes"; text: string; scenario?: number }
  /** Agrees to the version touched. One that was refused is kept for its words. */
  | { kind: "approve"; text: string; scenario?: number; version: string; refused?: string }
  /** To a question; `agree` is for one that asks whether a promise may be loosened. */
  | { kind: "answer"; question: number; text: string; agree?: boolean };
/** What the AI records of what it did. */
export type Done =
  | { kind: "offer"; version: string }
  /**
   * What was done about the first `count` of the words not sorted yet: those the AI has read.
   * `instead`: it takes the place of what was still to be done at that stage.
   */
  | { kind: "sort"; to: "none" | Stage; text: string; count: number; instead?: boolean }
  | { kind: "ask"; question: number; text: string; options?: string[]; loosens?: boolean }
  | { kind: "withdraw"; question: number; text: string }
  | { kind: "reopen"; text: string }
  /** The newest words were recorded by mistake: things stand as before them. */
  | { kind: "unsay"; text: string }
  /**
   * The behavior is fixed as it is at `version`. `asked`: the person's words that asked for what it
   * loosens, when they were not asked about it by itself.
   */
  | { kind: "settle"; version: string; loosens: boolean; asked?: string }
  /** The documents were taken to the other branch, where the work goes on. */
  | { kind: "carried"; to: Place };
export type Act = Said | Done;
export type Event = Act & Recorded;

export interface Question {
  number: number;
  text: string;
  options: string[];
  loosens: boolean;
  state: "open" | "answered" | "withdrawn";
  answer?: string;
  agree?: boolean;
}

export interface State {
  stage: Stage;
  /** The versions agreed on, while the agreement holds. */
  useCase: string | undefined;
  finish: string | undefined;
  /** The version the behavior is fixed as, while it is. */
  settled: string | undefined;
  /** The version people were given to touch in this stage. */
  offered: string | undefined;
  place: Place;
  questions: Question[];
  /** A person said yes to the loosening shown to them; good for the next settling alone. */
  mayLoosen: boolean;
  /** A person said no to it: no other words of theirs stand for a yes, until it is proposed anew. */
  mayNotLoosen: boolean;
  /** People's words not sorted yet. */
  unsorted: (Said & Recorded)[];
  /** How things stood before the newest words, while nothing was recorded after them. */
  before?: State | undefined;
}

export const START: State = {
  stage: "use-case",
  useCase: undefined,
  finish: undefined,
  settled: undefined,
  offered: undefined,
  place: "prototype",
  questions: [],
  mayLoosen: false,
  mayNotLoosen: false,
  unsorted: [],
};

const rank = (s: Stage) => STAGES.indexOf(s);
const isSaid = (e: Event): e is Said & Recorded =>
  ["comment", "request-changes", "approve", "answer"].includes(e.kind);
export const openQuestions = (s: State) => s.questions.filter((q) => q.state === "open");

/** Why an act would not be taken now, `head` being the newest version of the work. */
export function refusal(s: State, a: Act, head: string): string | undefined {
  const question = "question" in a && s.questions.find((q) => q.number === a.question);
  switch (a.kind) {
    case "approve":
      if (s.stage === "behavior")
        return t(
          "This is the behavior stage: there is nothing to approve",
          "いまはふるまいのステージで、approve するものはありません",
        );
      if (a.version !== head)
        return t(
          `${a.version.slice(0, 7)} is not the newest version`,
          `${a.version.slice(0, 7)} は今のバージョンではありません`,
        );
      if (s.offered !== head)
        return t(
          "The newest version is not offered for review yet",
          "今のバージョンは、まだレビューに出されていません",
        );
      return undefined;
    case "answer":
      if (!question || question.state === "withdrawn")
        return t(`There is no question ${a.question}`, `問い ${a.question} はありません`);
      if (question.loosens && question.state !== "open")
        return t(
          `Question ${a.question} has its reply already`,
          `問い ${a.question} の返事は、もう受けました`,
        );
      if (question.loosens && a.agree === undefined)
        return t(
          "This asks whether a promise may be loosened. Answer with --yes or --no",
          "約束を緩めてよいかの問いです。--yes か --no で答えてください",
        );
      return undefined;
    case "offer":
      if (s.stage === "behavior")
        return t(
          "No version is offered at the behavior stage",
          "ふるまいのステージでは、バージョンを出しません",
        );
      return s.unsorted.length > 0 ? unsorted() : undefined;
    case "sort":
      if (s.unsorted.length === 0)
        return t("There are no words to sort", "振り分ける言葉がありません");
      return a.count === s.unsorted.length
        ? undefined
        : t(
            `People have said ${s.unsorted.length} things by now. Read them all, then sort with that count`,
            `人の言葉は今 ${s.unsorted.length} 件です。全部読んでから、その数で振り分けてください`,
          );
    case "ask":
      if (s.stage === "use-case")
        return t(
          "This is the use case stage. Note the question down and ask it after the agreement",
          "ユースケースのステージです。問いは控えておき、合意のあとに出してください",
        );
      if (a.loosens && openQuestions(s).some((q) => q.loosens))
        return t(
          "A question of loosening is waiting for its reply already",
          "約束を緩める問いが、もう返事を待っています",
        );
      return undefined;
    case "withdraw":
      return question && question.state === "open"
        ? undefined
        : t(
            `No question ${a.question} is waiting for an answer`,
            `答えを待っている問い ${a.question} はありません`,
          );
    case "reopen":
      return s.stage === "finish"
        ? undefined
        : t("This is not the finish stage", "仕上がりのステージではありません");
    case "unsay":
      return s.before
        ? undefined
        : t(
            "There are no words to take back: only the newest can be, before anything else is recorded, and not those given on the pull request",
            "取り下げられる言葉がありません。取り下げられるのは最後に記録した言葉だけで、そのあと何か記録したものと、PR で届いたものは取り下げられません",
          );
    case "settle":
      if (s.stage !== "behavior")
        return t("This is not the behavior stage", "ふるまいのステージではありません");
      if (s.unsorted.length > 0) return unsorted();
      if (openQuestions(s).length > 0)
        return `${t("Questions are waiting for an answer", "答えを待っている問いがあります")}: ${openQuestions(
          s,
        )
          .map((q) => q.number)
          .join(", ")}`;
      if (a.loosens && s.mayNotLoosen)
        return t(
          "A person said no to loosening it. Settle it without, or propose anew (cupola ask --loosens)",
          "緩めることに、人が「いいえ」と答えています。緩めずに固定するか、もう一度聞いてください（cupola ask --loosens）",
        );
      if (a.loosens && !s.mayLoosen && !a.asked?.trim())
        return t(
          'Loosening a promise needs a person\'s consent. If they asked for just that, add their words with -c "…"; otherwise ask (cupola ask --loosens)',
          '約束を緩めるには、人の了解が要ります。人がまさにそれを頼んでいたなら、その言葉を -c "…" で添えてください。そうでなければ聞いてください（cupola ask --loosens）',
        );
      return undefined;
    default:
      return undefined;
  }
}
const unsorted = () =>
  t(
    "People's words are not sorted yet (cupola sort)",
    "まだ振り分けていない人の言葉があります（cupola sort）",
  );

/** Why the epic cannot be merged now. `behind`: the base has gone on without it. */
export function mergeRefusal(s: State, head: string, behind: boolean): string | undefined {
  if (s.stage !== "finish")
    return t("This is not at the finish stage yet", "まだ仕上がりのステージではありません");
  if (s.unsorted.length > 0) return unsorted();
  if (s.finish !== head)
    return s.finish === undefined
      ? t("The finish is not agreed on yet", "仕上がりにまだ合意していません")
      : t(
          "The version changed after the agreement. Touch it again and agree",
          "合意のあとにバージョンが変わりました。もう一度触って合意してください",
        );
  if (behind)
    return t(
      "The base branch has gone on. Once it is merged in, touch that version again and agree",
      "ベースブランチが先に進んでいます。それをマージしたバージョンを、もう一度触って合意してください",
    );
  return undefined;
}

/** Goes back to a stage, if it is an earlier one: every agreement from there on is to be made again. */
function backTo(s: State, goal: Stage): State {
  if (rank(goal) >= rank(s.stage)) return s;
  return {
    ...s,
    stage: goal,
    useCase: goal === "use-case" ? undefined : s.useCase,
    settled: undefined,
    finish: undefined,
    offered: undefined,
  };
}

const withQuestion = (s: State, number: number, change: Partial<Question>): Question[] =>
  s.questions.map((q) => (q.number === number ? { ...q, ...change } : q));
/** Loosening that was asked about or allowed is no longer what would be done. */
const forgetLoosening = (s: State): State => ({
  ...s,
  mayLoosen: false,
  mayNotLoosen: false,
  questions: s.questions.map((q) =>
    q.loosens && q.state === "open" ? { ...q, state: "withdrawn" as const } : q,
  ),
});

/** Words a person put on the host are theirs; those recorded here can have been put down wrongly. */
const canTakeBack = (e: Event) =>
  (e.kind === "comment" || e.kind === "request-changes") && !/^(review|comment)-/.test(e.ref);

export function apply(state: State, e: Event): State {
  if (e.kind === "unsay") return { ...(state.before ?? state), before: undefined };
  const after = fold(state, e);
  return { ...after, before: canTakeBack(e) ? { ...state, before: undefined } : undefined };
}

function fold(before: State, e: Event): State {
  const words = isSaid(e) && (e.kind !== "approve" || e.text.trim() !== "");
  const s = words ? { ...before, unsorted: [...before.unsorted, e] } : before;
  switch (e.kind) {
    case "approve":
      if (e.refused !== undefined) return s;
      return s.stage === "use-case"
        ? { ...s, stage: "behavior", useCase: e.version, offered: undefined }
        : { ...s, finish: e.version };
    case "request-changes":
      return { ...s, finish: undefined, offered: undefined };
    case "answer": {
      const question = s.questions.find((q) => q.number === e.question);
      const answered = { state: "answered" as const, answer: e.text };
      if (question?.loosens) {
        const questions = withQuestion(s, e.question, { ...answered, agree: e.agree === true });
        // A yes or a no with nothing added says all there is to it.
        const unsorted = e.text.trim() === "" ? before.unsorted : s.unsorted;
        return {
          ...s,
          questions,
          unsorted,
          mayLoosen: e.agree === true,
          mayNotLoosen: e.agree !== true,
        };
      }
      // A first answer leaves what was asked beside it; a changed one takes the ground from under it.
      const back = backTo(s, "behavior");
      const now = question?.state === "answered" ? forgetLoosening(back) : back;
      return { ...now, questions: withQuestion(now, e.question, answered) };
    }
    case "offer":
      return { ...s, offered: e.version };
    case "sort": {
      const sorted = { ...s, unsorted: s.unsorted.slice(e.count) };
      if (e.to === "none") return sorted;
      const back = backTo(sorted, e.to);
      // What needs a new version needs a new agreement to it.
      const redo = { ...back, finish: undefined, offered: undefined };
      return e.to === "use-case" ? forgetLoosening(redo) : redo;
    }
    case "ask": {
      const back = backTo(s, "behavior");
      const asked: Question = {
        number: e.question,
        text: e.text,
        options: e.options ?? [],
        loosens: e.loosens === true,
        state: "open",
      };
      return {
        ...back,
        questions: [...back.questions, asked],
        mayLoosen: asked.loosens ? false : back.mayLoosen,
        mayNotLoosen: asked.loosens ? false : back.mayNotLoosen,
      };
    }
    case "withdraw":
      return { ...s, questions: withQuestion(s, e.question, { state: "withdrawn" }) };
    case "reopen":
      return backTo(s, "behavior");
    case "settle":
      return {
        ...s,
        stage: "finish",
        settled: e.version,
        mayLoosen: false,
        mayNotLoosen: false,
      };
    case "carried":
      return { ...s, place: e.to };
    default:
      return s;
  }
}

/** What was put off to a stage, or sent back to it, and is still to be done there. */
export function toDoAt(stage: Stage, events: Event[]): string[] {
  let state = START;
  let todo: string[] = [];
  for (const e of inOrder(events)) {
    if (e.kind === "sort" && e.to === stage) todo = [...(e.instead ? [] : todo), e.text];
    // A stage has done its part once it has a new version out, or the behavior is fixed.
    const out = e.kind === "settle" ? "behavior" : e.kind === "offer" ? state.stage : undefined;
    if (out === stage) todo = [];
    state = apply(state, e);
  }
  return todo;
}

/** Events in the order they were recorded. */
export const inOrder = (events: Event[]) =>
  [...events].sort((a, b) => a.at.localeCompare(b.at) || a.ref.localeCompare(b.ref));
export const stateOf = (events: Event[]): State => inOrder(events).reduce(apply, START);

export const renderEvent = (e: Event): string => stringify(e);
export function parseEvent(source: string): Event {
  const e = parse(source) as Event | null;
  if (!e || typeof e.kind !== "string" || typeof e.at !== "string" || typeof e.ref !== "string")
    throw new Error(t("This is not the shape of a record file", "記録のファイルの形が違います"));
  return e;
}

/** People's words, for whoever is to sort them. */
export function describeWords(said: (Said & Recorded)[]): string {
  const what = {
    comment: t("comment", "コメント"),
    "request-changes": t("asks for changes", "直してほしい"),
    approve: t("said with an agreement", "合意に添えて"),
    answer: t("answer", "答え"),
  };
  return said
    .map((r) => {
      const where =
        r.kind === "answer"
          ? t(`question ${r.question}: `, `問い ${r.question}: `)
          : r.scenario === undefined
            ? ""
            : t(`scenario ${r.scenario}: `, `シナリオ ${r.scenario}: `);
      const text =
        r.text.trim() === ""
          ? t("(no words)", "（言葉なし）")
          : r.text.trim().replace(/\n/g, "\n  ");
      return `- [${where}${what[r.kind]}, ${r.by}] ${text}`;
    })
    .join("\n");
}

export function describeQuestion(q: Question): string {
  return [
    `${q.number}. ${q.text}${q.loosens ? t(" (yes / no)", "（はい / いいえ）") : ""}`,
    ...q.options.map((o, i) => `   ${"abcdefgh"[i] ?? "-"}. ${o}`),
  ].join("\n");
}

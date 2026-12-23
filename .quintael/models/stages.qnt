// 三つの合意の行き来。一つの合意の中の往復は review.qnt。要件は .ael/stages.k
module stages {
  type Stage = UseCase | Behavior | Finish | Merged
  type Question = Unasked | Open | Answered
  // 固定した約束を緩める案。Proposed は人の返事待ち
  type Loosening = NoLoosening | Proposed | Allowed
  type Op = Start | AgreeUseCase | Say | SendBack | Sort | Ask | Withdraw | Answer | Loosen | Decide
    | Fix | AgreeFinish | Merge
  type Result = Quiet | Ok | NotReady | WrongStage | StillOpen | NothingAsked | NotAgreed | Unsorted
    | NeedsConsent

  pure val QUESTIONS = Set("q1", "q2")
  pure val YES_NO = Set(true, false)
  // 言葉を直すために戻る所。今の段より後ろなら、今の段の中で直す
  pure val PLACES = Set(UseCase, Behavior, Finish)

  var stage: Stage
  var useCaseAgreed: bool
  var fixed: bool        // ふるまいを固定してあるか
  var everFixed: bool    // 一度でも固定したか
  var finishAgreed: bool
  var questions: str -> Question
  var loosening: Loosening
  var unsorted: bool     // 人の言葉で、まだ振り分けていないものがある
  // 最後の固定で、前に固定した約束が緩んだか。そのとき人が認めていたか
  var lastFix: { weakened: bool, consented: bool }
  var last: { op: Op, result: Result, from: Stage, had: bool } // 操作の前の段と、仕上がりの合意

  pure def rank(s: Stage): int =
    if (s == UseCase) 0 else if (s == Behavior) 1 else if (s == Finish) 2 else 3
  val waitsForPerson = or { QUESTIONS.exists(x => questions.get(x) == Open), loosening == Proposed }

  action says(o: Op, r: Result): bool = last' = { op: o, result: r, from: stage, had: finishAgreed }
  action keepFixes = all { everFixed' = everFixed, lastFix' = lastFix }
  action keepAgreements = all {
    useCaseAgreed' = useCaseAgreed, fixed' = fixed, finishAgreed' = finishAgreed,
  }
  action nothing(o: Op, r: Result): bool = all {
    stage' = stage, keepAgreements, keepFixes, questions' = questions, loosening' = loosening,
    unsorted' = unsorted, says(o, r),
  }
  // 前の段に戻る（もうそこなら、そのまま）。戻り先から後の合意は取り直しになる
  action backTo(goal: Stage): bool = all {
    stage' = if (rank(goal) < rank(stage)) goal else stage,
    useCaseAgreed' = and { useCaseAgreed, goal != UseCase },
    fixed' = false, finishAgreed' = false, keepFixes,
  }

  action init = all {
    stage' = UseCase, useCaseAgreed' = false, fixed' = false, everFixed' = false, finishAgreed' = false,
    questions' = QUESTIONS.mapBy(_ => Unasked), loosening' = NoLoosening, unsorted' = false,
    lastFix' = { weakened: false, consented: false },
    last' = { op: Start, result: Quiet, from: UseCase, had: false },
  }

  // ---- 人 ----

  // words は、合意に言葉を添えること
  action agreeUseCase(words: bool): bool =
    if (stage != UseCase) nothing(AgreeUseCase, WrongStage)
    else all {
      stage' = Behavior, useCaseAgreed' = true, fixed' = fixed, finishAgreed' = finishAgreed,
      keepFixes, questions' = questions, loosening' = loosening,
      unsorted' = or { unsorted, words }, says(AgreeUseCase, Ok),
    }
  action agreeFinish(words: bool): bool =
    if (stage != Finish) nothing(AgreeFinish, WrongStage)
    else all {
      stage' = stage, useCaseAgreed' = useCaseAgreed, fixed' = fixed, finishAgreed' = true,
      keepFixes, questions' = questions, loosening' = loosening,
      unsorted' = or { unsorted, words }, says(AgreeFinish, Ok),
    }
  action say =
    if (stage == Merged) nothing(Say, WrongStage)
    else all {
      stage' = stage, keepAgreements, keepFixes, questions' = questions, loosening' = loosening,
      unsorted' = true, says(Say, Ok),
    }
  action sendBack =
    if (stage == Merged) nothing(SendBack, WrongStage)
    else all {
      stage' = stage, useCaseAgreed' = useCaseAgreed, fixed' = fixed, finishAgreed' = false,
      keepFixes, questions' = questions, loosening' = loosening,
      unsorted' = true, says(SendBack, Ok),
    }
  // 問いに答える。前の答えを変えることもできる。
  // overturns は、答えが合意済みのユースケースと食い違うこと
  action answer(q: str, overturns: bool): bool =
    if (stage == Merged) nothing(Answer, WrongStage)
    else if (questions.get(q) == Unasked) nothing(Answer, NothingAsked)
    else all {
      backTo(if (overturns) UseCase else Behavior),
      questions' = questions.set(q, Answered),
      loosening' = if (overturns) NoLoosening else loosening,
      unsorted' = unsorted, says(Answer, Ok),
    }
  // 緩める案への返事
  action decide(yes: bool): bool =
    if (loosening != Proposed) nothing(Decide, NothingAsked)
    else all {
      stage' = stage, keepAgreements, keepFixes, questions' = questions,
      loosening' = if (yes) Allowed else NoLoosening, unsorted' = unsorted, says(Decide, Ok),
    }
  action merge =
    if (stage != Finish) nothing(Merge, WrongStage)
    else if (unsorted) nothing(Merge, Unsorted)
    else if (not(finishAgreed)) nothing(Merge, NotAgreed)
    else all {
      stage' = Merged, keepAgreements, keepFixes, questions' = questions, loosening' = loosening,
      unsorted' = unsorted, says(Merge, Ok),
    }

  // ---- AI ----

  // 人の言葉を振り分ける。goal は、直すのに戻らないといけない合意
  action sort(goal: Stage): bool =
    if (stage == Merged or not(unsorted)) nothing(Sort, NothingAsked)
    else all {
      if (rank(goal) < rank(stage)) backTo(goal)
      else all { stage' = stage, keepAgreements, keepFixes },
      questions' = questions, loosening' = if (goal == UseCase) NoLoosening else loosening,
      unsorted' = false, says(Sort, Ok),
    }
  // 要件が決まっていない所を見つけた
  action ask(q: str): bool =
    if (stage == UseCase or stage == Merged) nothing(Ask, WrongStage)
    else if (questions.get(q) != Unasked) nothing(Ask, NothingAsked)
    else all {
      backTo(Behavior), questions' = questions.set(q, Open), loosening' = loosening,
      unsorted' = unsorted, says(Ask, Ok),
    }
  // 要らなくなった問いを、理由を伝えて取り下げる
  action withdraw(q: str): bool =
    if (questions.get(q) != Open) nothing(Withdraw, NothingAsked)
    else all {
      stage' = stage, keepAgreements, keepFixes, questions' = questions.set(q, Unasked),
      loosening' = loosening, unsorted' = unsorted, says(Withdraw, Ok),
    }
  // 固定した約束を緩めたい
  action loosen =
    if (not(everFixed) or stage == UseCase or stage == Merged) nothing(Loosen, WrongStage)
    else if (loosening != NoLoosening) nothing(Loosen, NothingAsked)
    else all {
      backTo(Behavior), questions' = questions, loosening' = Proposed,
      unsorted' = unsorted, says(Loosen, Ok),
    }
  // ready は、要件とモデルに穴が無く、テスト群がそろっていること。
  // weakens は、前に固定した約束が緩んでいること。人の答えや言葉から緩んだときも同じ
  action fix(ready: bool, weakens: bool): bool = {
    val weakened = everFixed and weakens
    if (stage != Behavior) nothing(Fix, WrongStage)
    else if (unsorted) nothing(Fix, Unsorted)
    else if (waitsForPerson) nothing(Fix, StillOpen)
    else if (not(ready)) nothing(Fix, NotReady)
    else if (weakened and loosening != Allowed) nothing(Fix, NeedsConsent)
    else all {
      stage' = Finish, useCaseAgreed' = useCaseAgreed, fixed' = true, finishAgreed' = false,
      everFixed' = true, lastFix' = { weakened: weakened, consented: loosening == Allowed },
      questions' = questions, loosening' = NoLoosening, unsorted' = unsorted, says(Fix, Ok),
    }
  }

  action step = {
    nondet yes = YES_NO.oneOf()
    nondet weakens = YES_NO.oneOf()
    nondet q = QUESTIONS.oneOf()
    nondet goal = PLACES.oneOf()
    any {
      agreeUseCase(yes), agreeFinish(yes), say, sendBack, answer(q, yes), decide(yes), merge,
      sort(goal), ask(q), withdraw(q), loosen, fix(yes, weakens),
    }
  }

  // いつも成り立つ約束
  invariant inOrder = and {
    rank(stage) >= rank(Behavior) implies useCaseAgreed,
    rank(stage) >= rank(Finish) implies fixed,
    stage == Merged implies finishAgreed,
  }
  invariant laterAgreementsFall = and {
    fixed implies useCaseAgreed,
    finishAgreed implies fixed,
  }
  invariant fixedWithNothingOpen = fixed implies not(waitsForPerson)
  invariant loosenedWithConsent = lastFix.weakened implies lastFix.consented
  invariant consentFalls = stage == UseCase implies loosening == NoLoosening
  invariant wordsReadFirst = last.op == Fix and last.result == Ok implies not(unsorted)

  // 一度は起きるはずの場面
  observation fixedWithoutAsking = last.op == Fix and last.result == Ok
    and QUESTIONS.forall(x => questions.get(x) == Unasked)
  observation fixedAfterAnswers = last.op == Fix and last.result == Ok
    and QUESTIONS.exists(x => questions.get(x) == Answered)
  observation waitsForAnswer = last.op == Fix and last.result == StillOpen
  observation wordsBeforeFix = last.op == Fix and last.result == Unsorted
  observation answerOverturns = last.op == Answer and last.from == Behavior and stage == UseCase
  observation answerChanged = last.op == Answer and last.result == Ok and last.from == Finish
  observation questionDropped = last.op == Withdraw and last.result == Ok
  observation fixedInPlace = last.op == Sort and last.result == Ok and last.from == Finish and stage == Finish
  observation backToBehavior = last.op == Sort and last.from == Finish and stage == Behavior
  observation backToUseCase = last.op == Sort and last.from == Finish and stage == UseCase
  observation looseningAsked = last.op == Loosen and last.result == Ok and last.from == Finish
  observation looseningRefused = last.op == Decide and last.result == Ok and loosening == NoLoosening
  observation loosened = last.op == Fix and last.result == Ok and lastFix.weakened
  observation loosenedSilently = last.op == Fix and last.result == NeedsConsent
  observation holeFoundLate = last.op == Ask and last.result == Ok and last.from == Finish
  observation allAgreed = last.op == Merge and last.result == Ok
  observation mergeTooEarly = last.op == Merge and last.result == NotAgreed
  observation agreementTakenBack = last.op == SendBack and last.had
}

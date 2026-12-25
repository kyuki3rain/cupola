// Going between the three agreements. The back and forth within one is in review.qnt. The requirements are in .ael/stages.k
module stages {
  type Stage = UseCase | Behavior | Finish | Merged
  type Question = Unasked | Open | Answered
  // A proposal to loosen a settled promise. Proposed: waiting for a person's reply
  type Loosening = NoLoosening | Proposed | Allowed | Refused
  type Op = Start | AgreeUseCase | Say | SendBack | Sort | Ask | Withdraw | Answer | Loosen | Decide
    | DropLoosening | Reopen | Fix | AgreeFinish | Merge
  type Result = Quiet | Ok | NotReady | WrongStage | StillOpen | NothingAsked | NotAgreed | Unsorted
    | NeedsConsent

  pure val QUESTIONS = Set("q1", "q2")
  pure val YES_NO = Set(true, false)
  // Where a change has to be made to answer what was said. If that is later than the stage now, it is made within the stage now
  pure val PLACES = Set(UseCase, Behavior, Finish)

  var stage: Stage
  var useCaseAgreed: bool
  var fixed: bool        // whether the behavior is settled
  var finishAgreed: bool
  var questions: str -> Question
  var loosening: Loosening
  var unsorted: bool     // people said something that is not sorted yet
  // Whether the last settling loosened a promise settled before, and whether a person had asked for that or accepted it
  var lastFix: { weakened: bool, consented: bool, byWords: bool }
  var last: { op: Op, result: Result, from: Stage, had: bool } // the stage before the operation, and whether the finish was agreed on

  pure def rank(s: Stage): int =
    if (s == UseCase) 0 else if (s == Behavior) 1 else if (s == Finish) 2 else 3
  val waitsForPerson = or { QUESTIONS.exists(x => questions.get(x) == Open), loosening == Proposed }

  def consents(asked: bool): bool = or { loosening == Allowed, and { asked, loosening != Refused } }

  action says(o: Op, r: Result): bool = last' = { op: o, result: r, from: stage, had: finishAgreed }
  action keepFixes = lastFix' = lastFix
  action keepAgreements = all {
    useCaseAgreed' = useCaseAgreed, fixed' = fixed, finishAgreed' = finishAgreed,
  }
  action nothing(o: Op, r: Result): bool = all {
    stage' = stage, keepAgreements, keepFixes, questions' = questions, loosening' = loosening,
    unsorted' = unsorted, says(o, r),
  }
  // Goes back to an earlier stage (or stays, if already there). Agreements after it are to be made again
  action backTo(goal: Stage): bool = all {
    stage' = if (rank(goal) < rank(stage)) goal else stage,
    useCaseAgreed' = and { useCaseAgreed, goal != UseCase },
    fixed' = false, finishAgreed' = false, keepFixes,
  }

  action init = all {
    stage' = UseCase, useCaseAgreed' = false, fixed' = false, finishAgreed' = false,
    questions' = QUESTIONS.mapBy(_ => Unasked), loosening' = NoLoosening, unsorted' = false,
    lastFix' = { weakened: false, consented: false, byWords: false },
    last' = { op: Start, result: Quiet, from: UseCase, had: false },
  }

  // ---- People ----

  // words: something is said with the agreement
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
  // Answers a question. An earlier answer can be changed too, and a proposal to loosen is then no longer what would be done.
  // An answer is something people said as well, so it is sorted to decide where it goes
  action answer(q: str): bool =
    if (stage == Merged) nothing(Answer, WrongStage)
    else if (questions.get(q) == Unasked) nothing(Answer, NothingAsked)
    else all {
      backTo(Behavior), questions' = questions.set(q, Answered),
      loosening' = if (questions.get(q) == Answered) NoLoosening else loosening,
      unsorted' = true, says(Answer, Ok),
    }
  // The reply to a proposal to loosen
  action decide(yes: bool): bool =
    if (loosening != Proposed) nothing(Decide, NothingAsked)
    else all {
      stage' = stage, keepAgreements, keepFixes, questions' = questions,
      loosening' = if (yes) Allowed else Refused, unsorted' = unsorted, says(Decide, Ok),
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

  // Sorts what people said. needsFix: it cannot be answered without a change. goal: the agreement to go back to for it.
  // If it is redone from before the behavior, consent to loosen is no longer about what would be done
  action sort(goal: Stage, needsFix: bool): bool =
    if (stage == Merged or not(unsorted)) nothing(Sort, NothingAsked)
    else all {
      if (needsFix and rank(goal) < rank(stage)) backTo(goal)
      else all {
        stage' = stage, useCaseAgreed' = useCaseAgreed, fixed' = fixed,
        finishAgreed' = and { finishAgreed, not(needsFix) }, keepFixes,
      },
      questions' = questions,
      loosening' = if (needsFix and goal == UseCase) NoLoosening else loosening,
      unsorted' = false, says(Sort, Ok),
    }
  // Found something the requirements leave open
  action ask(q: str): bool =
    if (stage == UseCase or stage == Merged) nothing(Ask, WrongStage)
    else if (questions.get(q) != Unasked) nothing(Ask, NothingAsked)
    else all {
      backTo(Behavior), questions' = questions.set(q, Open), loosening' = loosening,
      unsorted' = unsorted, says(Ask, Ok),
    }
  // Withdraws a question no longer needed, with a reason
  action withdraw(q: str): bool =
    if (questions.get(q) != Open) nothing(Withdraw, NothingAsked)
    else all {
      stage' = stage, keepAgreements, keepFixes, questions' = questions.set(q, Unasked),
      loosening' = loosening, unsorted' = unsorted, says(Withdraw, Ok),
    }
  // Wants to loosen a settled promise
  action loosen =
    if (stage == UseCase or stage == Merged) nothing(Loosen, WrongStage)
    else if (loosening == Proposed) nothing(Loosen, NothingAsked)
    else all {
      backTo(Behavior), questions' = questions, loosening' = Proposed,
      unsorted' = unsorted, says(Loosen, Ok),
    }
  // Withdraws a proposal to loosen that is no longer needed
  action dropLoosening =
    if (loosening != Proposed) nothing(DropLoosening, NothingAsked)
    else all {
      stage' = stage, keepAgreements, keepFixes, questions' = questions, loosening' = NoLoosening,
      unsorted' = unsorted, says(DropLoosening, Ok),
    }
  // The AI opens the behavior stage again for a change that loosens nothing (such as adding a missing test)
  action reopen =
    if (stage != Finish) nothing(Reopen, WrongStage)
    else all {
      backTo(Behavior), questions' = questions, loosening' = loosening, unsorted' = unsorted,
      says(Reopen, Ok),
    }
  // ready: no gap in the requirements and the model, and the tests are all there.
  // weakens: a promise settled before is looser now, whether an earlier epic settled it or an answer loosened it.
  // asked: that is just what a person asked for in words recorded before, so they are not asked again
  action fix(ready: bool, weakens: bool, asked: bool): bool =
    if (stage != Behavior) nothing(Fix, WrongStage)
    else if (unsorted) nothing(Fix, Unsorted)
    else if (waitsForPerson) nothing(Fix, StillOpen)
    else if (not(ready)) nothing(Fix, NotReady)
    else if (weakens and not(consents(asked))) nothing(Fix, NeedsConsent)
    else all {
      stage' = Finish, useCaseAgreed' = useCaseAgreed, fixed' = true, finishAgreed' = false,
      lastFix' = { weakened: weakens, consented: consents(asked), byWords: loosening != Allowed },
      questions' = questions, loosening' = NoLoosening, unsorted' = unsorted, says(Fix, Ok),
    }

  action step = {
    nondet yes = YES_NO.oneOf()
    nondet weakens = YES_NO.oneOf()
    nondet asked = YES_NO.oneOf()
    nondet q = QUESTIONS.oneOf()
    nondet goal = PLACES.oneOf()
    any {
      agreeUseCase(yes), agreeFinish(yes), say, sendBack, answer(q), decide(yes), merge,
      sort(goal, yes), ask(q), withdraw(q), loosen, dropLoosening, reopen, fix(yes, weakens, asked),
    }
  }

  // Always holds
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

  // Scenes that must come about at least once
  observation fixedWithoutAsking = last.op == Fix and last.result == Ok
    and QUESTIONS.forall(x => questions.get(x) == Unasked)
  observation fixedAfterAnswers = last.op == Fix and last.result == Ok
    and QUESTIONS.exists(x => questions.get(x) == Answered)
  observation waitsForAnswer = last.op == Fix and last.result == StillOpen
  observation wordsBeforeFix = last.op == Fix and last.result == Unsorted
  observation answerOverturns = last.op == Sort and last.from == Behavior and stage == UseCase
    and QUESTIONS.exists(x => questions.get(x) == Answered)
  observation answerChanged = last.op == Answer and last.result == Ok and last.from == Finish
  // Another question got its first answer while the proposal to loosen waited for its reply
  observation answeredBesideLoosening = last.op == Answer and last.result == Ok and loosening == Proposed
  observation questionDropped = last.op == Withdraw and last.result == Ok
  observation fixedInPlace = last.op == Sort and last.result == Ok and last.had
    and stage == Finish and not(finishAgreed)
  observation backToBehavior = last.op == Sort and last.from == Finish and stage == Behavior
  observation backToUseCase = last.op == Sort and last.from == Finish and stage == UseCase
  observation nothingToFix = last.op == Sort and last.result == Ok and finishAgreed
  observation reopened = last.op == Reopen and last.result == Ok
  observation looseningDropped = last.op == DropLoosening and last.result == Ok
  observation looseningAsked = last.op == Loosen and last.result == Ok and last.from == Finish
  observation looseningRefused = last.op == Decide and last.result == Ok and loosening == Refused
  observation loosened = last.op == Fix and last.result == Ok and lastFix.weakened
  observation loosenedAsAsked = last.op == Fix and last.result == Ok and lastFix.weakened
    and lastFix.byWords
  // The AI says a person asked for it, but they refused it when it was shown to them
  observation refusalStands = last.op == Fix and last.result == NeedsConsent and loosening == Refused
  observation loosenedSilently = last.op == Fix and last.result == NeedsConsent
  observation holeFoundLate = last.op == Ask and last.result == Ok and last.from == Finish
  observation allAgreed = last.op == Merge and last.result == Ok
  observation mergeTooEarly = last.op == Merge and last.result == NotAgreed
  observation agreementTakenBack = last.op == SendBack and last.had
}

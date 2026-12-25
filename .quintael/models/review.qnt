// The back and forth of offering the implementation to people, getting their agreement and merging it. The agreement on the use cases is the same but for the merge.
// The requirements are in .ael/review.k
module review {
  type Op = Start | Commit | Offer | Approve | SendBack | Say | Unsay | Sort | Reopen | BaseMoves | TakeInBase | Merge
  type Result = Quiet | Ok | NotReady | Unsorted | NotShown | Stale | NotAgreed | Behind | Done
  // The version a person names when agreeing. Older: a newer version was made after they touched it
  type Named = Newest | Older
  // What was agreed on. at: the version agreed to; shown: the version on offer then; named: the version the person named
  type Agreement = { at: int, shown: int, named: Named }

  // How things stood before the newest words. can: nothing was recorded after them
  type Before = { can: bool, agreement: Agreement, shown: int, unsorted: bool }

  pure val NAMED = Set(Newest, Older)
  pure val YES_NO = Set(true, false)
  pure val NONE: Agreement = { at: -1, shown: -1, named: Newest }
  pure val NO_WORDS: Before = { can: false, agreement: NONE, shown: -1, unsorted: false }

  var version: int     // the newest version
  var shown: int       // the version offered to people; -1 for none
  var agreement: Agreement
  var unsorted: bool   // people said something that is not sorted yet
  var before: Before
  var behind: bool     // the base branch has gone on
  var merged: int      // the version merged; -1 for not yet
  // had: whether there was an agreement before this operation. words: whether words came with the agreement
  var last: { op: Op, result: Result, had: bool, words: bool }

  val done = merged != -1
  val asItIs: Before = { can: true, agreement: agreement, shown: shown, unsorted: unsorted }
  action says(o: Op, r: Result): bool = last' = { op: o, result: r, had: agreement.at != -1, words: false }
  action keepVersion = all { version' = version, shown' = shown }
  action keepRest = all { behind' = behind, merged' = merged }
  action nothing(o: Op, r: Result): bool = all {
    before' = before, keepVersion, agreement' = agreement, unsorted' = unsorted, keepRest, says(o, r),
  }

  action init = all {
    version' = 0, shown' = -1, agreement' = NONE, unsorted' = false, before' = NO_WORDS, behind' = false, merged' = -1,
    last' = { op: Start, result: Quiet, had: false, words: false },
  }

  // ---- AI ----

  // A version halfway through the work, not offered to people
  action commit =
    if (done) nothing(Commit, Done)
    else all {
      before' = before, version' = version + 1, shown' = shown, agreement' = agreement, unsorted' = unsorted,
      keepRest, says(Commit, Ok),
    }
  // Offers a new version for people to touch. ready: it passes the checks of its stage
  action offer(ready: bool): bool =
    if (done) nothing(Offer, Done)
    else if (unsorted) nothing(Offer, Unsorted)
    else all {
      version' = version + 1, shown' = if (ready) version + 1 else shown,
      agreement' = agreement, unsorted' = unsorted, before' = if (ready) NO_WORDS else before, keepRest,
      says(Offer, if (ready) Ok else NotReady),
    }
  // Sorts what people said. needsFix: it cannot be answered without changing the version, and then the agreement is made again
  action sort(needsFix: bool): bool =
    if (done) nothing(Sort, Done)
    else if (not(unsorted)) nothing(Sort, Quiet)
    else all {
      version' = version, shown' = if (needsFix) -1 else shown,
      agreement' = if (needsFix) NONE else agreement, unsorted' = false, before' = NO_WORDS, keepRest,
      says(Sort, Ok),
    }
  // Went back to an earlier stage and came to this one again (as stages does). Versions offered and agreements made before no longer count
  action reopen =
    if (done) nothing(Reopen, Done)
    else all {
      version' = version, shown' = -1, agreement' = NONE, unsorted' = unsorted, before' = NO_WORDS, keepRest,
      says(Reopen, Ok),
    }
  action takeInBase =
    if (done) nothing(TakeInBase, Done)
    else if (not(behind)) nothing(TakeInBase, Quiet)
    else all {
      version' = version + 1, shown' = shown, agreement' = agreement, unsorted' = unsorted, before' = before,
      behind' = false, merged' = merged, says(TakeInBase, Ok),
    }

  // ---- People ----

  // Agrees by naming the version that was touched. words: something is said with it
  action approve(named: Named, words: bool): bool = {
    // The words are kept even when it is refused
    val answer =
      if (done) Done else if (named == Older) Stale else if (shown != version) NotShown else Ok
    all {
      keepVersion, keepRest,
      agreement' = if (answer == Ok) { at: version, shown: shown, named: named } else agreement,
      unsorted' = or { unsorted, words and not(done) },
      // Recorded when it is taken, and when it is refused with words
      before' = if (not(done) and (answer == Ok or words)) NO_WORDS else before,
      last' = { op: Approve, result: answer, had: agreement.at != -1, words: words },
    }
  }
  action sendBack =
    if (done) nothing(SendBack, Done)
    else all {
      version' = version, shown' = -1, agreement' = NONE, unsorted' = true, before' = asItIs, keepRest,
      says(SendBack, Ok),
    }
  // Only says something, neither agreeing nor sending back
  action say =
    if (done) nothing(Say, Done)
    else all { keepVersion, agreement' = agreement, unsorted' = true, before' = asItIs, keepRest, says(Say, Ok) }
  // Takes the newest words back: they were recorded by mistake
  action unsay =
    if (done) nothing(Unsay, Done)
    else if (not(before.can)) nothing(Unsay, Quiet)
    else all {
      version' = version, shown' = before.shown, agreement' = before.agreement,
      unsorted' = before.unsorted, before' = NO_WORDS, keepRest, says(Unsay, Ok),
    }
  action merge =
    if (done) nothing(Merge, Done)
    else if (unsorted) nothing(Merge, Unsorted)
    else if (agreement.at != version) nothing(Merge, NotAgreed)
    else if (behind) nothing(Merge, Behind)
    else all {
      keepVersion, agreement' = agreement, unsorted' = unsorted, before' = NO_WORDS, behind' = behind,
      merged' = version, says(Merge, Ok),
    }

  // ---- Others ----

  action baseMoves = all {
    keepVersion, agreement' = agreement, unsorted' = unsorted, before' = before,
    behind' = not(done), merged' = merged, says(BaseMoves, Quiet),
  }

  action step = {
    nondet ok = YES_NO.oneOf()
    nondet named = NAMED.oneOf()
    any {
      commit, offer(ok), sort(ok), reopen, takeInBase, approve(named, ok), sendBack, say, unsay, merge, baseMoves,
    }
  }

  // Always holds
  invariant agreedOnNamed = agreement.at != -1 implies agreement.named == Newest
  invariant agreedOnShown = agreement.at == agreement.shown
  invariant mergedAsAgreed = done implies merged == agreement.at
  invariant wordsNotLost = done implies not(unsorted)
  invariant mergedOnNewestBase = done implies not(behind)

  // Scenes that must come about at least once
  observation notReadyToShow = last.op == Offer and last.result == NotReady
  observation wordsBeforeOffer = last.op == Offer and last.result == Unsorted
  observation agreed = last.op == Approve and last.result == Ok
  observation changedAfterTouch = last.op == Approve and last.result == Stale
  observation notShownYet = last.op == Approve and last.result == NotShown
  observation agreementTakenBack = last.op == SendBack and last.result == Ok and last.had
  observation wordsWithAgreement = last.op == Approve and last.result == Ok and last.words
  observation wordsOfRefused = last.op == Approve and last.result == Stale and last.words and unsorted
  observation wordsHoldMerge = last.op == Merge and last.result == Unsorted and agreement.at == version
  observation wordsNeedFix = last.op == Sort and last.had and agreement.at == -1
  observation wordsNeedNoFix = last.op == Sort and last.result == Ok and agreement.at == version
  observation agreementRestored = last.op == Unsay and not(last.had) and agreement.at != -1
  observation tooLateToTakeBack = last.op == Unsay and last.result == Quiet and unsorted
  observation merges = last.op == Merge and last.result == Ok
  observation baseWentAhead = last.op == Merge and last.result == Behind
  observation changedAfterAgreement = last.op == Merge and last.result == NotAgreed and agreement.at != -1
}

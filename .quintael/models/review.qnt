// 本実装を人に出し、合意を得てマージするまでの往復。ユースケースの合意も、マージのほかは同じ。
// 要件は .ael/review.k
module review {
  type Op = Start | Commit | Offer | Approve | SendBack | Say | Sort | Reopen | BaseMoves | TakeInBase | Merge
  type Result = Quiet | Ok | NotReady | Unsorted | NotShown | Stale | NotAgreed | Behind | Done
  // 人が合意するときに名指しする版。Older は、触ったあとに新しい版ができていたとき
  type Named = Newest | Older
  // 合意したこと。at は合意した版、shown はそのとき人に出してあった版、named は人が名指しした版
  type Agreement = { at: int, shown: int, named: Named }

  pure val NAMED = Set(Newest, Older)
  pure val YES_NO = Set(true, false)
  pure val NONE: Agreement = { at: -1, shown: -1, named: Newest }

  var version: int     // 今の版
  var shown: int       // 人に出した版。-1 は出していない
  var agreement: Agreement
  var unsorted: bool   // 人の言葉で、まだ振り分けていないものがある
  var behind: bool     // ベースブランチが先に進んでいる
  var merged: int      // マージした版。-1 はまだ
  // had は、この操作の前に合意があったか。words は、合意に言葉を添えたか
  var last: { op: Op, result: Result, had: bool, words: bool }

  val done = merged != -1
  action says(o: Op, r: Result): bool = last' = { op: o, result: r, had: agreement.at != -1, words: false }
  action keepVersion = all { version' = version, shown' = shown }
  action keepRest = all { behind' = behind, merged' = merged }
  action nothing(o: Op, r: Result): bool = all {
    keepVersion, agreement' = agreement, unsorted' = unsorted, keepRest, says(o, r),
  }

  action init = all {
    version' = 0, shown' = -1, agreement' = NONE, unsorted' = false, behind' = false, merged' = -1,
    last' = { op: Start, result: Quiet, had: false, words: false },
  }

  // ---- AI ----

  // 作業の途中の版。人には出していない
  action commit =
    if (done) nothing(Commit, Done)
    else all {
      version' = version + 1, shown' = shown, agreement' = agreement, unsorted' = unsorted,
      keepRest, says(Commit, Ok),
    }
  // 新しい版を、人に触ってもらうために出す。ready は、その段の確認を通ること
  action offer(ready: bool): bool =
    if (done) nothing(Offer, Done)
    else if (unsorted) nothing(Offer, Unsorted)
    else all {
      version' = version + 1, shown' = if (ready) version + 1 else shown,
      agreement' = agreement, unsorted' = unsorted, keepRest,
      says(Offer, if (ready) Ok else NotReady),
    }
  // 人の言葉を振り分ける。needsFix は、版を直さないと応えられないこと。直すなら合意は取り直しになる
  action sort(needsFix: bool): bool =
    if (done) nothing(Sort, Done)
    else if (not(unsorted)) nothing(Sort, Quiet)
    else all {
      version' = version, shown' = if (needsFix) -1 else shown,
      agreement' = if (needsFix) NONE else agreement, unsorted' = false, keepRest, says(Sort, Ok),
    }
  // 前の段に戻り、またこの段に来た（stages で段が戻ったとき）。前に出した版も合意も、もう使えない
  action reopen =
    if (done) nothing(Reopen, Done)
    else all {
      version' = version, shown' = -1, agreement' = NONE, unsorted' = unsorted, keepRest,
      says(Reopen, Ok),
    }
  action takeInBase =
    if (done) nothing(TakeInBase, Done)
    else if (not(behind)) nothing(TakeInBase, Quiet)
    else all {
      version' = version + 1, shown' = shown, agreement' = agreement, unsorted' = unsorted,
      behind' = false, merged' = merged, says(TakeInBase, Ok),
    }

  // ---- 人 ----

  // 触った版を名指しして合意する。words は、言葉を添えること
  action approve(named: Named, words: bool): bool = {
    // 断っても、添えた言葉は残す
    val answer =
      if (done) Done else if (named == Older) Stale else if (shown != version) NotShown else Ok
    all {
      keepVersion, keepRest,
      agreement' = if (answer == Ok) { at: version, shown: shown, named: named } else agreement,
      unsorted' = or { unsorted, words and not(done) },
      last' = { op: Approve, result: answer, had: agreement.at != -1, words: words },
    }
  }
  action sendBack =
    if (done) nothing(SendBack, Done)
    else all {
      version' = version, shown' = -1, agreement' = NONE, unsorted' = true, keepRest,
      says(SendBack, Ok),
    }
  // 合意も差し戻しもせず、言葉だけ残す
  action say =
    if (done) nothing(Say, Done)
    else all { keepVersion, agreement' = agreement, unsorted' = true, keepRest, says(Say, Ok) }
  action merge =
    if (done) nothing(Merge, Done)
    else if (unsorted) nothing(Merge, Unsorted)
    else if (agreement.at != version) nothing(Merge, NotAgreed)
    else if (behind) nothing(Merge, Behind)
    else all {
      keepVersion, agreement' = agreement, unsorted' = unsorted, behind' = behind,
      merged' = version, says(Merge, Ok),
    }

  // ---- ほかの人 ----

  action baseMoves = all {
    keepVersion, agreement' = agreement, unsorted' = unsorted,
    behind' = not(done), merged' = merged, says(BaseMoves, Quiet),
  }

  action step = {
    nondet ok = YES_NO.oneOf()
    nondet named = NAMED.oneOf()
    any {
      commit, offer(ok), sort(ok), reopen, takeInBase, approve(named, ok), sendBack, say, merge, baseMoves,
    }
  }

  // いつも成り立つ約束
  invariant agreedOnNamed = agreement.at != -1 implies agreement.named == Newest
  invariant agreedOnShown = agreement.at == agreement.shown
  invariant mergedAsAgreed = done implies merged == agreement.at
  invariant wordsNotLost = done implies not(unsorted)
  invariant mergedOnNewestBase = done implies not(behind)

  // 一度は起きるはずの場面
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
  observation merges = last.op == Merge and last.result == Ok
  observation baseWentAhead = last.op == Merge and last.result == Behind
  observation changedAfterAgreement = last.op == Merge and last.result == NotAgreed and agreement.at != -1
}

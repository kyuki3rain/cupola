// The flow of one epic, from its seal to its merge: people, the AI and the pull request act in any
// order, and a command reads the facts in one step and acts on them in a later one.
module flow {
  // One work commit: what it holds matters only as far as the promises below speak of it.
  type Version = { id: int, green: bool, explained: bool }
  type Kind = Approve | Changes | Comment
  type Review = { id: int, kind: Kind, commit: int, saw: int }
  // What a command read: factsOf().
  type Facts = { agreed: bool, built: bool, head: Version, log: Set[Review] }
  // Uncommitted changes in a worktree, and whether its tests pass with them.
  type Tree = { dirty: bool, green: bool }
  type WaitAt = WIdle | WRead | WWaiting
  type ReviewAt = RIdle | RRead
  type MergeAt = MIdle | MRead | MTested

  pure val NONE: Version = { id: -1, green: false, explained: false }
  pure val CLEAN: Tree = { dirty: false, green: false }
  pure val NO_FACTS: Facts = { agreed: false, built: false, head: NONE, log: Set() }
  pure val COMMITS = 5
  pure val REVIEWS = 3

  var proto: Version          // prototype/<id>, its newest work commit
  var protoLog: Set[Review]   // the reviews recorded on it
  var protoTree: Tree
  var epic: Version           // epic/<id>
  var epicLog: Set[Review]
  var epicTree: Tree
  var agreed: bool            // the documents are on epic/<id>
  var built: bool
  var protoAtOrigin: Version  // what the pull requests show
  var epicAtOrigin: Version
  var protoPr: bool           // the prototype's pull request is open
  var epicPr: bool            // the epic's is open and ready to merge
  var onPr: Set[Review]       // given on the open pull request, not taken in yet
  var said: Set[Review]       // every review a person gave
  var seen: int               // the version the person touched last
  var agreement: Version      // the version whose documents were carried
  var approval: Review        // the approve it went by
  var merged: Version         // what is in the base
  var commits: int
  var wait: { at: WaitAt, f: Facts, ready: int } // ready: the version it found ready
  var review: { at: ReviewAt, onEpic: bool, r: Review }
  var merge: { at: MergeAt, f: Facts }

  pure val NO_REVIEW: Review = { id: -1, kind: Comment, commit: -1, saw: -1 }

  // ---- facts ----

  pure def closingOf(log: Set[Review], commit: int): Review =
    log.filter(r => r.kind != Comment and r.commit == commit)
      .fold(NO_REVIEW, (a, r) => if (r.id > a.id) r else a)

  val log = if (agreed) epicLog else protoLog
  val top = if (agreed) epic else proto
  // syncedFacts(): what is on the pull request is taken in first.
  // After the agreement, so is what still reached the prototype.
  val facts: Facts = {
    agreed: agreed, built: built, head: top,
    log: log.union(onPr).union(if (agreed) protoLog else Set()),
  }

  // Recording a review pushes what is under it; the epic's window goes back to draft if that is new.
  action pushes(onEpic: bool): bool = all {
    protoAtOrigin' = if (onEpic) protoAtOrigin else proto,
    epicAtOrigin' = if (onEpic) epic else epicAtOrigin,
    protoPr' = protoPr,
    epicPr' = if (onEpic and epic.id != epicAtOrigin.id) false else epicPr,
  }

  action takeIn = all {
    protoLog' = if (agreed) protoLog else protoLog.union(onPr),
    epicLog' = if (agreed) epicLog.union(onPr).union(protoLog) else epicLog,
    onPr' = Set(),
    if (onPr == Set()) all { keepOrigin, keepWindows } else pushes(agreed),
  }
  action keepLogs = all { protoLog' = protoLog, epicLog' = epicLog, onPr' = onPr }
  action keepWork = all {
    proto' = proto, protoTree' = protoTree, epic' = epic, epicTree' = epicTree, built' = built,
    commits' = commits,
  }
  action keepOrigin = all { protoAtOrigin' = protoAtOrigin, epicAtOrigin' = epicAtOrigin }
  action keepWindows = all { protoPr' = protoPr, epicPr' = epicPr }
  action keepAgreement = all { agreed' = agreed, agreement' = agreement, approval' = approval }
  action keepPerson = all { said' = said, seen' = seen }
  action keepRuns = all { wait' = wait, review' = review, merge' = merge }

  action init = {
    pure val sealed: Version = { id: 0, green: false, explained: true }
    all {
      proto' = sealed, protoLog' = Set(), protoTree' = CLEAN,
      epic' = NONE, epicLog' = Set(), epicTree' = CLEAN,
      agreed' = false, built' = false,
      protoAtOrigin' = sealed, epicAtOrigin' = NONE, protoPr' = false, epicPr' = false,
      onPr' = Set(), said' = Set(), seen' = -1,
      agreement' = NONE, approval' = NO_REVIEW, merged' = NONE, commits' = 0,
      wait' = { at: WIdle, f: NO_FACTS, ready: -1 },
      review' = { at: RIdle, onEpic: false, r: NO_REVIEW },
      merge' = { at: MIdle, f: NO_FACTS },
    }
  }

  // Just after an agreement, to look closely at what comes before the merge.
  action initAgreed = {
    pure val v: Version = { id: 0, green: true, explained: true }
    pure val a: Review = { id: 0, kind: Approve, commit: 0, saw: 0 }
    all {
      proto' = v, protoLog' = Set(a), protoTree' = CLEAN,
      epic' = { id: 100, green: false, explained: true }, epicLog' = Set(a), epicTree' = CLEAN,
      agreed' = true, built' = false,
      protoAtOrigin' = v, epicAtOrigin' = { id: 100, green: false, explained: true },
      protoPr' = false, epicPr' = false,
      onPr' = Set(), said' = Set(a), seen' = 0,
      agreement' = v, approval' = a, merged' = NONE, commits' = 0,
      wait' = { at: WIdle, f: NO_FACTS, ready: -1 },
      review' = { at: RIdle, onEpic: false, r: NO_REVIEW },
      merge' = { at: MIdle, f: NO_FACTS },
    }
  }

  // ---- the AI ----

  // It works while its wait is not running, on the branch the work is on.
  action aiEdits = {
    nondet green = Set(true, false).oneOf()
    all {
      wait.at == WIdle,
      merged == NONE,
      protoTree' = if (agreed) protoTree else { dirty: true, green: green },
      epicTree' = if (agreed) { dirty: true, green: green } else epicTree,
      proto' = proto, epic' = epic, built' = built, commits' = commits,
      merged' = merged, keepLogs, keepOrigin, keepWindows, keepAgreement, keepPerson, keepRuns,
    }
  }

  action aiCommits = {
    nondet green = Set(true, false).oneOf()
    nondet explained = Set(true, false).oneOf()
    val v: Version = { id: commits + 1, green: green, explained: explained }
    all {
      wait.at == WIdle,
      merged == NONE,
      commits < COMMITS,
      commits' = commits + 1,
      proto' = if (agreed) proto else v,
      epic' = if (agreed) v else epic,
      protoTree' = if (agreed) protoTree else CLEAN,
      epicTree' = if (agreed) CLEAN else epicTree,
      built' = agreed,
      merged' = merged, keepLogs, keepOrigin, keepWindows, keepAgreement, keepPerson, keepRuns,
    }
  }

  // ---- people ----

  // cupola try <epic>: the worktree as it is now. It tells a version only when that is committed.
  action personTouches = all {
    seen' = if (if (agreed) epicTree.dirty else protoTree.dirty) seen else top.id,
    said' = said,
    merged' = merged, keepWork, keepLogs, keepOrigin, keepWindows, keepAgreement, keepRuns,
  }

  // cupola review reads the facts...
  action reviewReads = {
    nondet kind = Set(Approve, Changes, Comment).oneOf()
    val r: Review = { id: said.size(), kind: kind, commit: top.id, saw: seen }
    all {
      review.at == RIdle,
      merged == NONE,
      seen >= 0,
      kind == Approve implies seen == top.id, // -a <version>
      said.size() < REVIEWS,
      said' = said.union(Set(r)),
      seen' = seen,
      review' = { at: RRead, onEpic: agreed, r: r },
      takeIn,
      wait' = wait, merge' = merge,
      merged' = merged, keepWork, keepAgreement,
    }
  }
  // ...and then writes on the branch it read, pushing what is under the review.
  action reviewWrites = all {
    review.at == RRead,
    protoLog' = if (review.onEpic) protoLog else protoLog.union(Set(review.r)),
    epicLog' = if (review.onEpic) epicLog.union(Set(review.r)) else epicLog,
    onPr' = onPr,
    pushes(review.onEpic),
    review' = { at: RIdle, onEpic: false, r: NO_REVIEW },
    wait' = wait, merge' = merge,
    merged' = merged, keepWork, keepAgreement, keepPerson,
  }

  // A review on the pull request is of the commit it shows.
  action reviewsOnPr = {
    nondet kind = Set(Approve, Changes, Comment).oneOf()
    val shown = if (agreed) epicAtOrigin else protoAtOrigin
    val r: Review = { id: said.size(), kind: kind, commit: shown.id, saw: shown.id }
    all {
      if (agreed) epicPr else protoPr,
      merged == NONE,
      said.size() < REVIEWS,
      said' = said.union(Set(r)),
      seen' = shown.id,
      onPr' = onPr.union(Set(r)),
      protoLog' = protoLog, epicLog' = epicLog,
      merged' = merged, keepWork, keepOrigin, keepWindows, keepAgreement, keepRuns,
    }
  }

  // The merge button on the pull request.
  action mergesOnPr = all {
    epicPr,
    merged == NONE,
    merged' = epicAtOrigin,
    keepWork, keepLogs, keepOrigin, keepWindows, keepAgreement, keepPerson, keepRuns,
  }

  // ---- cupola wait ----

  // Reads the facts.
  action waitStarts = all {
    wait.at == WIdle,
    merged == NONE,
    wait' = { at: WRead, f: facts, ready: -1 },
    takeIn,
    review' = review, merge' = merge,
    merged' = merged, keepWork, keepAgreement, keepPerson,
  }

  val answered = closingOf(wait.f.log, wait.f.head.id)

  // An approve of the prototype: its documents, as they were read, go to the epic's branch.
  action waitAgrees = all {
    wait.at != WIdle,
    not(wait.f.agreed),
    answered.kind == Approve,
    wait.ready == wait.f.head.id,
    not(agreed), // the epic's branch is moved only from where it was read
    agreed' = true,
    agreement' = wait.f.head,
    approval' = answered,
    epic' = { id: 100 + wait.f.head.id, green: false, explained: true },
    epicAtOrigin' = { id: 100 + wait.f.head.id, green: false, explained: true },
    epicLog' = wait.f.log,
    protoLog' = protoLog, onPr' = onPr, protoPr' = false, epicPr' = epicPr,
    protoAtOrigin' = protoAtOrigin,
    wait' = { at: WIdle, f: NO_FACTS, ready: -1 },
    review' = review, merge' = merge,
    proto' = proto, protoTree' = protoTree, epicTree' = CLEAN, built' = false, commits' = commits,
    merged' = merged, keepPerson,
  }

  // A request for changes, or nothing built yet: said to the AI at once.
  action waitTells = all {
    wait.at != WIdle,
    or { answered.kind == Changes, wait.f.agreed and not(wait.f.built) },
    wait' = { at: WIdle, f: NO_FACTS, ready: -1 },
    review' = review, merge' = merge,
    merged' = merged, keepWork, keepLogs, keepOrigin, keepWindows, keepAgreement, keepPerson,
  }

  // mustBeReady(): the worktree is clean, at the version that was read, green and explained.
  def isReady(f: Facts): bool = all {
    f.agreed == agreed,
    top.id == f.head.id,
    not(if (agreed) epicTree.dirty else protoTree.dirty),
    f.head.green,
    f.head.explained,
  }

  // Otherwise each new version has to be ready; then it is pushed and, unless it is approved
  // already, its window opens.
  action waitChecks = all {
    wait.at != WIdle,
    wait.ready != wait.f.head.id,
    answered.kind != Changes,
    wait.f.agreed implies wait.f.built,
    if (isReady(wait.f)) all {
      wait' = { at: WWaiting, f: wait.f, ready: wait.f.head.id },
      protoAtOrigin' = if (agreed) protoAtOrigin else proto,
      epicAtOrigin' = if (agreed) epic else epicAtOrigin,
      protoPr' = if (agreed or answered.kind == Approve) protoPr else true,
      epicPr' = if (agreed) true else epicPr,
    } else all {
      wait' = { at: WIdle, f: NO_FACTS, ready: -1 },
      keepWindows, keepOrigin,
    },
    review' = review, merge' = merge,
    merged' = merged, keepWork, keepLogs, keepAgreement, keepPerson,
  }

  action waitPolls = all {
    wait.at == WWaiting,
    wait' = { at: WWaiting, f: facts, ready: wait.ready },
    takeIn,
    review' = review, merge' = merge,
    merged' = merged, keepWork, keepAgreement, keepPerson,
  }

  // The time is up, or the session is cut short, at any point.
  action waitStops = all {
    wait.at != WIdle,
    wait' = { at: WIdle, f: NO_FACTS, ready: -1 },
    review' = review, merge' = merge,
    merged' = merged, keepWork, keepLogs, keepOrigin, keepWindows, keepAgreement, keepPerson,
  }

  // ---- cupola merge ----

  action mergeReads = all {
    merge.at == MIdle,
    merged == NONE,
    agreed,
    built,
    closingOf(facts.log, top.id).kind != Changes,
    merge' = { at: MRead, f: facts },
    takeIn,
    wait' = wait, review' = review,
    merged' = merged, keepWork, keepAgreement, keepPerson,
  }
  action mergeTests = all {
    merge.at == MRead,
    merge' = if (isReady(merge.f)) { at: MTested, f: merge.f } else { at: MIdle, f: NO_FACTS },
    wait' = wait, review' = review,
    merged' = merged, keepWork, keepLogs, keepOrigin, keepWindows, keepAgreement, keepPerson,
  }
  // What is merged is the tip that was read.
  action mergeMerges = all {
    merge.at == MTested,
    merged == NONE,
    merged' = merge.f.head,
    merge' = { at: MIdle, f: NO_FACTS },
    wait' = wait, review' = review,
    keepWork, keepLogs, keepOrigin, keepWindows, keepAgreement, keepPerson,
  }

  action step = any {
    aiEdits, aiCommits,
    personTouches, reviewReads, reviewWrites, reviewsOnPr, mergesOnPr,
    waitStarts, waitAgrees, waitTells, waitChecks, waitPolls, waitStops,
    mergeReads, mergeTests, mergeMerges,
  }

  // ---- the promises ----

  // People agree only on a prototype that was green and whose changes were explained.
  val agreedOnReady = agreed implies (agreement.green and agreement.explained)
  // What was agreed on is what the person had touched.
  val agreedOnSeen = agreed implies approval.saw == agreement.id
  // What is merged passed its tests and accounts for its documents.
  val mergedGreen = merged != NONE implies merged.green
  val mergedExplained = merged != NONE implies merged.explained
  // A review is where the work goes on, or on its way there.
  val noReviewLost = merged == NONE implies said.forall(r => or {
    log.contains(r),
    onPr.contains(r),
    agreed and protoLog.contains(r), // taken in by the next command
    review.at == RRead and review.r == r,
  })
  // To be sure the model gets anywhere.
  val neverMerged = merged == NONE
}

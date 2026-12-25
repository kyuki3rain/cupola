# The model is .quintael/models/review.qnt
import ael
import ael.impl
import ael.ref

ael.Requirement("show_only_ready") {
    title = "Only a version that passed its checks is offered"
    statement = "The AI can offer people a version to touch only when it passes the checks of its stage and everything people said has been sorted."
    description = "At the finish stage the checks are that the behavior is as it was settled, that every test of the product passes and that the base branch is merged in. A prototype has no such check: the AI goes through the scenarios itself, and a person touches it."
}
ael.Requirement("approve_names_version") {
    title = "Only the version that was touched can be agreed to"
    statement = "Agreement to the use cases or the finish holds only when the version a person names as the one they touched is the newest one the AI offered."
    description = "It is refused, each with its own reason, when a newer version was made after the touch and when the newest version has not been offered yet. Whether they really touched it is not checked."
}
ael.Requirement("take_back") {
    title = "Sending it back"
    statement = "A person can send the work back until it is merged, even after agreeing."
    description = "Sending it back undoes the agreement of that stage, and there can be no agreement until a version is offered again. The same goes for coming back to a stage after going to an earlier one: versions offered and agreements made before no longer count. Once the use cases are agreed on and the next stage has begun, sending back is treated as words, and the agreement to the use cases is undone only when they are sorted to go back that far."
}
ael.Requirement("keep_words") {
    title = "What people say is kept"
    statement = "A person can say something at any time until the merge, and the AI sorts it before going on."
    description = "Words that come with an agreement are treated the same, and they are kept even if the agreement is refused. If they cannot be answered without a change, the agreement is undone and made again on the changed version. If nothing has to change, as with an impression, the agreement stays."
}
ael.Requirement("take_back_words") {
    title = "Words recorded by mistake are taken back"
    statement = "Words recorded by mistake can be taken back while nothing was recorded after them, and the epic then stands as it did before them."
    description = "Such as something said about a tool and recorded as a request for a change to the product. An agreement those words had undone holds again. Words a person gave on the host themselves are not taken back."
}
ael.Requirement("merge_agreed_version") {
    title = "The agreed version is merged"
    statement = "A person can merge when the version whose finish was agreed on is the newest and has the latest of the base branch in it."
    description = "If the version changes after the agreement, it is touched and agreed on again. If the base branch has gone on, it is merged in first, which makes a new version."
}

ael.Invariant("agreed_on_named") {
    title = "No agreement to what was not touched"
    statement = "Agreement to the use cases or the finish is always to the version a person named as the one they touched."
    scope = [ref.component("flow")]
}
ael.Invariant("agreed_on_shown") {
    title = "No agreement to what does not pass"
    statement = "Agreement to the use cases or the finish is always to a version that passed the checks of its stage and was offered to people."
    scope = [ref.component("flow")]
}
ael.Invariant("merged_as_agreed") {
    title = "Only what was agreed on is merged"
    statement = "The merged version is the very version whose finish was agreed on."
    scope = [ref.component("flow")]
}
ael.Invariant("words_not_lost") {
    title = "No words are left behind"
    statement = "A merged epic has no words of people that were not sorted."
    scope = [ref.component("flow")]
}
ael.Invariant("merged_on_newest_base") {
    title = "No merge on an old base"
    statement = "The merged version has in it the latest of the base branch as it was at the merge."
    scope = [ref.component("flow")]
}

ael.Decision("finish_and_merge_apart") {
    title = "Agreeing to the finish is not merging"
    statement = "Agreement to the finish does not merge the epic until a person says so."
    rationale = "Cupola does not know when the base branch is released."
    motivated_by = [ref.requirement("merge_agreed_version")]
    governs = [ref.component("flow")]
    rejected_alternatives = { merge_on_approve = "It would go in the moment it is agreed on, whatever the release needs." }
}

ael.Decision("cases_do_not_age_the_base") {
    title = "More cases do not make the base old"
    statement = "When all that is new on the base branch is cases and the queue, the latest is taken to be merged in."
    rationale = "The product has not changed, yet every case put down would mean touching and agreeing again."
    motivated_by = [ref.requirement("merge_agreed_version")]
    governs = [ref.component("flow")]
    rejected_alternatives = { any_commit = "In local mode cases go into the base branch too, so putting one down would undo the agreements of every epic." }
}
ael.Decision("sort_what_was_read") {
    title = "Sort by the number that was read"
    statement = "The AI says how many it read when sorting, and is refused if that is not the number there is now."
    rationale = "So that words that came in while reading are not dealt with unread."
    motivated_by = [ref.requirement("keep_words")]
    governs = [ref.component("flow")]
    rejected_alternatives = { sort_all = "Sorting would mark words as dealt with that were not read yet." }
}

impl.Bind(ref.requirement("show_only_ready")) {
    verified_by = [
        impl.file(".quintael/models/review.qnt", "notReadyToShow")
        impl.file(".quintael/models/review.qnt", "wordsBeforeOffer")
        impl.file(".ael/review.k")
    ]
}
impl.Bind(ref.requirement("approve_names_version")) {
    verified_by = [
        impl.file(".quintael/models/review.qnt", "agreed")
        impl.file(".quintael/models/review.qnt", "changedAfterTouch")
        impl.file(".quintael/models/review.qnt", "notShownYet")
    ]
}
impl.Bind(ref.requirement("take_back")) {
    verified_by = [
        impl.file(".quintael/models/review.qnt", "agreementTakenBack")
    ]
}
impl.Bind(ref.requirement("keep_words")) {
    verified_by = [
        impl.file(".quintael/models/review.qnt", "wordsWithAgreement")
        impl.file(".quintael/models/review.qnt", "wordsOfRefused")
        impl.file(".quintael/models/review.qnt", "wordsHoldMerge")
        impl.file(".quintael/models/review.qnt", "wordsNeedFix")
        impl.file(".quintael/models/review.qnt", "wordsNeedNoFix")
    ]
}
impl.Bind(ref.requirement("take_back_words")) {
    verified_by = [
        impl.file(".quintael/models/review.qnt", "agreementRestored")
        impl.file(".quintael/models/review.qnt", "tooLateToTakeBack")
    ]
}
impl.Bind(ref.requirement("merge_agreed_version")) {
    verified_by = [
        impl.file(".quintael/models/review.qnt", "merges")
        impl.file(".quintael/models/review.qnt", "baseWentAhead")
        impl.file(".quintael/models/review.qnt", "changedAfterAgreement")
    ]
}
impl.Bind(ref.invariant("agreed_on_named")) {
    verified_by = [impl.file(".quintael/models/review.qnt", "agreedOnNamed")]
}
impl.Bind(ref.invariant("agreed_on_shown")) {
    verified_by = [impl.file(".quintael/models/review.qnt", "agreedOnShown")]
}
impl.Bind(ref.invariant("merged_as_agreed")) {
    verified_by = [impl.file(".quintael/models/review.qnt", "mergedAsAgreed")]
}
impl.Bind(ref.invariant("words_not_lost")) {
    verified_by = [impl.file(".quintael/models/review.qnt", "wordsNotLost")]
}
impl.Bind(ref.invariant("merged_on_newest_base")) {
    verified_by = [impl.file(".quintael/models/review.qnt", "mergedOnNewestBase")]
}

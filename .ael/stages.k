# The model is .quintael/models/stages.qnt
import ael
import ael.impl
import ael.ref

ael.Requirement("three_agreements") {
    title = "Three agreements in order"
    statement = "An epic is agreed on in the order use cases, behavior, finish, and can be merged once it has all three."
    description = "The use cases are agreed on by touching a rough prototype: who does what and gets what, and outside requirements that cannot be changed later. The finish is agreed on by touching the real implementation: how things are shown, how it is to use, how fast it feels."
}
ael.Requirement("fix_behavior") {
    title = "Settling the behavior"
    statement = "At the behavior stage people answer what the AI found to be open, and it is settled once everything is answered and the checks pass."
    description = "With no questions at all it is settled without calling anyone. If people have said something, that is sorted first. The AI withdraws, with a reason, a question no longer needed, such as when the use cases change. The checks are that no gap is found in the requirements and the model and that the tests are all there."
}
ael.Requirement("answer_overturns_use_case") {
    title = "When an answer changes the use cases"
    statement = "If a person's answer contradicts the agreed use cases, the epic goes back to the agreement on the use cases."
    description = "An answer is sorted like anything else people say, and there the AI decides whether it contradicts them."
}
ael.Requirement("change_an_answer") {
    title = "Changing an answer"
    statement = "Until the merge, a person can change the answer to a question they answered before."
    description = "If it changes after the behavior was settled, the epic goes back to the behavior stage to settle it again."
}
ael.Requirement("go_back") {
    title = "Going back to an earlier agreement"
    statement = "When the work is sent back, it is fixed at the same stage if that can be done without changing the tests of the earlier agreements, and goes back to that agreement if it cannot."
    description = "Going back undoes every agreement after the one gone back to, and they are made again. Questions people answered stay answered and are not asked again. The agreement to the finish is undone the moment the work is sent back. For words that need no change it stays."
}
ael.Requirement("loosen_with_consent") {
    title = "Loosening a promise takes a person's consent"
    statement = "A settled promise is loosened only when a person asked for that change, or accepted it after it was shown to them with the reason."
    description = "The same goes for promises settled in earlier epics. If it is refused, the behavior is settled again with the promise as it was. When it is just what a person asked for, by an answer or by any other words, they are not asked again: the words it rests on are recorded with the settling. When it turns out to reach further than that, it is shown and asked about. What a person refused is not done on the strength of other words: it takes a new proposal. The consent is good for settling what was shown, once, and is void if an answer given before changes or if the epic is to be redone from before the behavior. A proposal no longer needed is withdrawn. When it is asked beside other questions, they can be answered in any order."
}
ael.Requirement("tighten_silently") {
    title = "Changes that loosen nothing"
    statement = "A change that loosens no promise is not shown to people, but the epic goes back to the behavior stage to settle it again."
    description = "Such as making a promise stricter, or changing the wording. Linking one more test to a settled promise changes nothing about it, and needs no going back."
}
ael.Requirement("hole_found_late") {
    title = "Gaps found late"
    statement = "If something the requirements leave open is found at the finish stage, the epic goes back to the behavior stage and a person is asked."
}

ael.Invariant("agreements_in_order") {
    title = "No agreement is skipped"
    statement = "The behavior stage comes only after the agreement on the use cases, the finish stage only after the behavior is settled, and the merge only after the agreement on the finish."
    scope = [ref.component("flow")]
}
ael.Invariant("later_agreements_fall") {
    title = "No agreement is left without its ground"
    statement = "The behavior is settled only while the use cases are agreed on, and the agreement to the finish holds only while the behavior is settled."
    scope = [ref.component("flow")]
}
ael.Invariant("fixed_with_nothing_open") {
    title = "Nothing is settled with an answer missing"
    statement = "While the behavior is settled, no question waits for a person's answer and no proposal to loosen a promise is left."
    scope = [ref.component("flow")]
}
ael.Invariant("loosened_with_consent") {
    title = "No promise is loosened in silence"
    statement = "A settled promise gets looser only after a person has asked for it or accepted it, and never against their refusal."
    scope = [ref.component("flow")]
}
ael.Invariant("consent_falls") {
    title = "Old consent is not used again"
    statement = "During the use case stage, neither a proposal to loosen a promise nor consent to one is left."
    scope = [ref.component("flow")]
}
ael.Invariant("words_read_first") {
    title = "Nothing is settled with words unread"
    statement = "When the behavior is settled, there are no words of people that were not sorted."
    scope = [ref.component("flow")]
}

ael.Decision("sorting_is_the_ais") {
    title = "The AI decides how far to go back"
    statement = "Which agreement to go back to is not left to the person: the AI decides it by whether the work can be fixed without changing the tests of the earlier agreements."
    rationale = "People only have to say what troubles them, without learning the stages."
    motivated_by = [ref.requirement("go_back")]
    governs = [ref.component("flow")]
    rejected_alternatives = { person_chooses = "Nobody could send work back without knowing Cupola's stages." }
}

impl.Bind(ref.requirement("three_agreements")) {
    verified_by = [
        impl.file(".quintael/models/stages.qnt", "allAgreed")
        impl.file(".quintael/models/stages.qnt", "mergeTooEarly")
        impl.file(".ael/stages.k")
    ]
}
impl.Bind(ref.requirement("fix_behavior")) {
    verified_by = [
        impl.file(".quintael/models/stages.qnt", "fixedWithoutAsking")
        impl.file(".quintael/models/stages.qnt", "fixedAfterAnswers")
        impl.file(".quintael/models/stages.qnt", "waitsForAnswer")
        impl.file(".quintael/models/stages.qnt", "wordsBeforeFix")
        impl.file(".quintael/models/stages.qnt", "questionDropped")
    ]
}
impl.Bind(ref.requirement("answer_overturns_use_case")) {
    verified_by = [
        impl.file(".quintael/models/stages.qnt", "answerOverturns")
    ]
}
impl.Bind(ref.requirement("change_an_answer")) {
    verified_by = [
        impl.file(".quintael/models/stages.qnt", "answerChanged")
    ]
}
impl.Bind(ref.requirement("go_back")) {
    verified_by = [
        impl.file(".quintael/models/stages.qnt", "fixedInPlace")
        impl.file(".quintael/models/stages.qnt", "backToBehavior")
        impl.file(".quintael/models/stages.qnt", "backToUseCase")
        impl.file(".quintael/models/stages.qnt", "agreementTakenBack")
        impl.file(".quintael/models/stages.qnt", "nothingToFix")
    ]
}
impl.Bind(ref.requirement("loosen_with_consent")) {
    verified_by = [
        impl.file(".quintael/models/stages.qnt", "looseningAsked")
        impl.file(".quintael/models/stages.qnt", "looseningRefused")
        impl.file(".quintael/models/stages.qnt", "answeredBesideLoosening")
        impl.file(".quintael/models/stages.qnt", "loosened")
        impl.file(".quintael/models/stages.qnt", "loosenedAsAsked")
        impl.file(".quintael/models/stages.qnt", "refusalStands")
        impl.file(".quintael/models/stages.qnt", "loosenedSilently")
        impl.file(".quintael/models/stages.qnt", "looseningDropped")
    ]
}
impl.Bind(ref.requirement("tighten_silently")) {
    verified_by = [
        impl.file(".quintael/models/stages.qnt", "reopened")
    ]
}
impl.Bind(ref.requirement("hole_found_late")) {
    verified_by = [
        impl.file(".quintael/models/stages.qnt", "holeFoundLate")
    ]
}
impl.Bind(ref.invariant("agreements_in_order")) {
    verified_by = [impl.file(".quintael/models/stages.qnt", "inOrder")]
}
impl.Bind(ref.invariant("later_agreements_fall")) {
    verified_by = [impl.file(".quintael/models/stages.qnt", "laterAgreementsFall")]
}
impl.Bind(ref.invariant("fixed_with_nothing_open")) {
    verified_by = [impl.file(".quintael/models/stages.qnt", "fixedWithNothingOpen")]
}
impl.Bind(ref.invariant("loosened_with_consent")) {
    verified_by = [impl.file(".quintael/models/stages.qnt", "loosenedWithConsent")]
}
impl.Bind(ref.invariant("consent_falls")) {
    verified_by = [impl.file(".quintael/models/stages.qnt", "consentFalls")]
}
impl.Bind(ref.invariant("words_read_first")) {
    verified_by = [impl.file(".quintael/models/stages.qnt", "wordsReadFirst")]
}

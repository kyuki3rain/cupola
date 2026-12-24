# モデルは .quintael/models/stages.qnt
import ael
import ael.impl
import ael.ref

ael.Requirement("three_agreements") {
    title = "三つの合意を順に取る"
    statement = "一つのエピックは、ユースケース、ふるまい、仕上がりの順に合意を取り、三つがそろうとマージできる。"
    description = "ユースケースは粗いプロトタイプを触って、誰が何をして何を得るかと、後で変えられない外部の要件に合意する。仕上がりは本実装を触って、見せ方、使い勝手、体感の速さに合意する。"
}
ael.Requirement("fix_behavior") {
    title = "ふるまいを固定する"
    statement = "ふるまいの段では、AI が見つけた決まっていない所に人が答え、全部に答えがそろい確認が通ると固定する。"
    description = "問いが一つも無ければ、人を呼ばずに固定する。人の言葉が残っていれば、先に振り分ける。ユースケースが変わるなどして要らなくなった問いは、AI が理由を伝えて取り下げる。確認は、要件とモデルに穴が見つからず、テスト群がそろっていること。"
}
ael.Requirement("answer_overturns_use_case") {
    title = "答えがユースケースを変えるとき"
    statement = "人の答えが合意済みのユースケースと食い違うなら、ユースケースの合意まで戻る。"
    description = "答えも人の言葉として振り分け、食い違うかどうかは AI がそこで決める。"
}
ael.Requirement("change_an_answer") {
    title = "答えを変える"
    statement = "人は、マージされるまで、前に答えた問いの答えを変えられる。"
    description = "固定したあとに変えたら、ふるまいの段に戻って固定し直す。"
}
ael.Requirement("go_back") {
    title = "前の合意まで戻る"
    statement = "差し戻されたとき、前の合意のテストを変えずに直せるなら同じ段で直し、変えないと直せないならその合意まで戻る。"
    description = "戻ると、戻り先から後の合意は無効になり、取り直す。前に人が答えた問いは、答えたまま残り、聞き直さない。差し戻した時点で、仕上がりの合意は消える。直す所の無い言葉なら、合意は残る。"
}
ael.Requirement("loosen_with_consent") {
    title = "約束を緩めるときは人に聞く"
    statement = "固定した約束を緩めるときは、理由を添えて人に見せ、認められてから固定し直す。"
    description = "前のエピックで固定した約束も同じ。断られたら、元の約束のまま固定し直す。人の答えや差し戻しの言葉から緩むときも、何が緩むかを見せて確かめる。緩めてよいという返事は、見せたものを次に固定する一回だけに効き、前に答えた問いの答えが変わるか、ふるまいより前から直すことになったら無効になる。要らなくなった案は取り下げる。ほかの問いと一緒に出したときは、どちらから答えてもよい。"
}
ael.Requirement("tighten_silently") {
    title = "約束を緩めない変更"
    statement = "約束を緩めない変更は人に見せないが、ふるまいの段に戻って固定し直す。"
    description = "足りないテストを足すとき、約束を厳しくするとき、言い回しを直すときなど。"
}
ael.Requirement("hole_found_late") {
    title = "あとから見つかった穴"
    statement = "仕上がりの段で要件の決まっていない所が見つかったら、ふるまいの段に戻って人に聞く。"
}

ael.Invariant("agreements_in_order") {
    title = "合意を飛ばさない"
    statement = "ふるまいの段はユースケースの合意のあと、仕上がりの段はふるまいの固定のあと、マージは仕上がりの合意のあとにだけある。"
    scope = [ref.component("flow")]
}
ael.Invariant("later_agreements_fall") {
    title = "土台の無い合意を残さない"
    statement = "ふるまいの固定はユースケースの合意がある間だけ、仕上がりの合意はふるまいが固定されている間だけ有効である。"
    scope = [ref.component("flow")]
}
ael.Invariant("fixed_with_nothing_open") {
    title = "答えの無いまま固定しない"
    statement = "ふるまいが固定されている間、人の答えを待つ問いも、緩める案も残っていない。"
    scope = [ref.component("flow")]
}
ael.Invariant("loosened_with_consent") {
    title = "黙って約束を緩めない"
    statement = "固定した約束が緩むのは、人がそれを認めたあとだけである。"
    scope = [ref.component("flow")]
}
ael.Invariant("consent_falls") {
    title = "古い了解を使い回さない"
    statement = "ユースケースの段にいる間、約束を緩める案も、緩めてよいという返事も残っていない。"
    scope = [ref.component("flow")]
}
ael.Invariant("words_read_first") {
    title = "言葉を読まずに固定しない"
    statement = "ふるまいを固定したとき、振り分けていない人の言葉は無い。"
    scope = [ref.component("flow")]
}

ael.Decision("sorting_is_the_ais") {
    title = "戻り先は AI が決める"
    statement = "差し戻しでどの合意まで戻るかは、人に選ばせず、AI が前の合意のテストを変えずに直せるかで決める。"
    rationale = "人は困ったことを言えばよく、段の区別を覚えなくて済む。"
    motivated_by = [ref.requirement("go_back")]
    governs = [ref.component("flow")]
    rejected_alternatives = { person_chooses = "人が Cupola の段を知らないと差し戻せなくなる。" }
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

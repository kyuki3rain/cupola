# モデルは .quintael/models/review.qnt
import ael
import ael.impl
import ael.ref

ael.Requirement("show_only_ready") {
    title = "確認を通った版だけを出す"
    statement = "AI が人に触ってもらうために出せるのは、その段の確認を通り、人の言葉を全部振り分け終えた版だけである。"
    description = "ユースケースの段の確認は、プロトタイプが立ち上がりシナリオが通ること。仕上がりの段の確認は、固定したテスト群を含む全部のテストが通ること。"
}
ael.Requirement("approve_names_version") {
    title = "触った版にだけ合意できる"
    statement = "ユースケースと仕上がりの合意は、人が触った版として名指しした版が、AI が出した今の版と同じときだけ成り立つ。"
    description = "触ったあとに新しい版ができていたときと、今の版がまだ出されていないときは、それぞれの理由で断る。本当に触ったかどうかは確かめない。"
}
ael.Requirement("take_back") {
    title = "差し戻す"
    statement = "人は、合意したあとでも、マージされるまでは差し戻せる。"
    description = "差し戻すと、その段の合意は消え、もう一度出すまで合意できない。前の段に戻ってまた来たときも同じで、前に出した版や合意は使えない。ユースケースに合意して次の段へ進んだあとは、差し戻しも言葉として扱い、ユースケースの合意が消えるのは、そこまで戻ると振り分けたとき。"
}
ael.Requirement("keep_words") {
    title = "人の言葉を残す"
    statement = "人は、マージされるまでいつでも言葉を残せて、AI はそれを振り分けてから次へ進む。"
    description = "合意に添えた言葉も同じように扱い、合意が断られても言葉は残す。直さないと応えられない言葉なら、合意は消え、直した版で取り直す。感想のように直す所の無い言葉なら、合意はそのまま残る。"
}
ael.Requirement("merge_agreed_version") {
    title = "合意した版をマージする"
    statement = "人は、仕上がりに合意した版が今の版で、ベースブランチの最新を取り込んであるときにマージできる。"
    description = "合意のあとに版が変わったら、もう一度触って合意する。ベースブランチが先に進んでいたら、取り込んで新しい版にしてからにする。"
}

ael.Invariant("agreed_on_named") {
    title = "触っていないものに合意しない"
    statement = "ユースケースと仕上がりの合意は、いつも、人が触った版として名指しした版への合意である。"
    scope = [ref.component("flow")]
}
ael.Invariant("agreed_on_shown") {
    title = "通っていないものに合意しない"
    statement = "ユースケースと仕上がりの合意は、いつも、その段の確認を通って人に出された版への合意である。"
    scope = [ref.component("flow")]
}
ael.Invariant("merged_as_agreed") {
    title = "合意したものだけがマージされる"
    statement = "マージされた版は、仕上がりに合意した版と同じである。"
    scope = [ref.component("flow")]
}
ael.Invariant("words_not_lost") {
    title = "人の言葉を置き去りにしない"
    statement = "マージされたエピックに、振り分けていない人の言葉は無い。"
    scope = [ref.component("flow")]
}
ael.Invariant("merged_on_newest_base") {
    title = "古い土台の上でマージしない"
    statement = "マージされた版は、マージしたときのベースブランチの最新を含んでいる。"
    scope = [ref.component("flow")]
}

ael.Decision("finish_and_merge_apart") {
    title = "仕上がりの合意とマージは別"
    statement = "仕上がりに合意しても、人が合図するまでマージしない。"
    rationale = "ベースブランチがいつリリースされるかを Cupola は知らない。"
    motivated_by = [ref.requirement("merge_agreed_version")]
    governs = [ref.component("flow")]
    rejected_alternatives = { merge_on_approve = "合意した瞬間に、リリースの都合と関係なく入ってしまう。" }
}

ael.Decision("cases_do_not_age_the_base") {
    title = "ケースが増えただけなら、土台は古くならない"
    statement = "ベースブランチに新しく入ったものがケースと着手順だけなら、最新を取り込んでいるとみなす。"
    rationale = "製品は変わっていないのに、ケースを置くたびに触り直しと合意の取り直しになる。"
    motivated_by = [ref.requirement("merge_agreed_version")]
    governs = [ref.component("flow")]
    rejected_alternatives = { any_commit = "ローカルモードではケースもベースブランチに入るので、置くだけで全部のエピックの合意が消える。" }
}
ael.Decision("sort_what_was_read") {
    title = "読んだ件数で振り分ける"
    statement = "AI は読んだ言葉の件数を言って振り分け、件数が今と違えば断られる。"
    rationale = "読んでいる間に届いた言葉を、読まずに片づけてしまわないため。"
    motivated_by = [ref.requirement("keep_words")]
    governs = [ref.component("flow")]
    rejected_alternatives = { sort_all = "振り分けると、まだ読んでいない言葉まで済んだことになる。" }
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

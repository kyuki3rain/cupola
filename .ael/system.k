import ael
import ael.impl
import ael.ref

ael.Component("flow") {
    title = "流れ"
    statement = "一つのエピックを、三つの合意を経てマージまで進める。"
    satisfies = [
        ref.requirement("three_agreements")
        ref.requirement("fix_behavior")
        ref.requirement("answer_overturns_use_case")
        ref.requirement("change_an_answer")
        ref.requirement("go_back")
        ref.requirement("loosen_with_consent")
        ref.requirement("tighten_silently")
        ref.requirement("hole_found_late")
        ref.requirement("show_only_ready")
        ref.requirement("approve_names_version")
        ref.requirement("take_back")
        ref.requirement("keep_words")
        ref.requirement("merge_agreed_version")
    ]
    preserves = [
        ref.invariant("agreements_in_order")
        ref.invariant("later_agreements_fall")
        ref.invariant("fixed_with_nothing_open")
        ref.invariant("loosened_with_consent")
        ref.invariant("consent_falls")
        ref.invariant("words_read_first")
        ref.invariant("agreed_on_named")
        ref.invariant("agreed_on_shown")
        ref.invariant("merged_as_agreed")
        ref.invariant("words_not_lost")
        ref.invariant("merged_on_newest_base")
    ]
}
impl.Bind(ref.component("flow")) { owns = [impl.glob("**")] }

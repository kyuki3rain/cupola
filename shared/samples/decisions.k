import ael.ref
import ext.decided

decided.Decided("member_any_amount") {
    title = "会員は金額を問わない"
    statement = "会員は、いくら買っても送料を無料にする。"
    rationale = "会員になる得をはっきりさせたいから"
    by = "人"
    words = "金額は関係なし"
    governs = [ref.requirement("shipping_fee")]
}

decided.Decided("left_is_guest") {
    title = "退会した人の扱い"
    statement = "退会した人は、会員でない人と同じに扱う。"
    rationale = "会員の特典は会員の間だけのもの。"
    by = "AI"
    governs = [ref.requirement("shipping_fee")]
}

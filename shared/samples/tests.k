import ael.impl
import ael.ref

impl.Bind(ref.constraint("member_free")) {
    verified_by = [
        impl.symbol("test_member_pays_no_shipping", "tests/test_cart.py", "web::cart")
        impl.symbol("test_mail_shows_free_shipping", "tests/test_mail.py", "web::mail")
    ]
}

# シンボルで指せないテストは、ファイルと「← テストの名前」。前からあるテストも、そのままつなげる。
impl.Bind(ref.constraint("empty_cart")) {
    verified_by = [impl.file("tests/features/cart.feature", "web::cart ← Empty cart shows no shipping line")]
}

import ael.impl
import ael.ref

impl.Bind(ref.constraint("member_free")) {
    verified_by = [
        impl.symbol("member_pays_no_shipping", "shop-web/test/cart.test.ts", "order::cart")
        impl.symbol("confirm_shows_free_shipping", "shop-web/test/confirm.test.ts", "order::confirm")
    ]
}

# シンボルで指せないテストは、ファイルと「← テストの名前」。前からあるテストも、そのままつなげる。
impl.Bind(ref.constraint("empty_cart")) {
    verified_by = [impl.file("shop-web/features/cart.feature", "order::cart ← Empty cart shows no shipping line")]
}

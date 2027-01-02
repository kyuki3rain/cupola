import ael
import ael.impl
import ael.ref

ael.Component("order") {
    title = "注文"
    statement = "カートから注文までを受け持つ。"
}

ael.Requirement("shipping_fee") {
    title = "送料"
    statement = "会員は送料が無料。会員でない人は、5,000円以上で無料、それより下は500円かかる。"
}

ael.Operation(ref.component("order"), "cart") {
    title = "カート"
    statement = "カートの商品と送料を見せる。"
    satisfies = [ref.requirement("shipping_fee")]
}
impl.Bind(ref.component("order").operation("cart")) { code = [impl.symbol("cartPage", "shop-web/src/cart.ts")] }

ael.Operation(ref.component("order"), "confirm") {
    title = "注文の確認"
    statement = "注文する前に、送料と合計を見せる。"
    satisfies = [ref.requirement("shipping_fee")]
}
impl.Bind(ref.component("order").operation("confirm")) { code = [impl.symbol("confirmPage", "shop-web/src/confirm.ts")] }

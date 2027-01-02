import ael.ref
import ext.scenario

scenario.Scenario("member_free") {
    title = "会員は送料がかからない"
    given = ["会員のカートに 1,000円の商品がある"]
    when_ = ["カートを見る"]
    then = ["送料は「送料無料」と出る"]
    keeps = [ref.requirement("shipping_fee")]
}

scenario.Scenario("guest_free_from_5000") {
    title = "会員でない人は5,000円から無料"
    given = ["会員でない人のカートに 5,000円の商品がある"]
    when_ = ["カートを見る"]
    then = ["送料は「送料無料」と出る"]
    keeps = [ref.requirement("shipping_fee")]
}

scenario.Scenario("empty_cart") {
    title = "カートが空"
    given = ["会員のカートが空である"]
    when_ = ["カートを見る"]
    then = ["送料の行は出ない"]
    keeps = [ref.requirement("shipping_fee")]
    only = [ref.component("order").operation("cart")]
    deep = True
}

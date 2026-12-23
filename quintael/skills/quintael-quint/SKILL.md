---
name: quintael-quint
description: AEL の要件のうち状態や順番が絡むものを Quint のモデルに書く（あれば直す）。別の AI に AEL と照合させ、合うまで直す。quintael-ael の次に使う。
---

# Quint に書く

モデルは**要件**を動く形にしたもの。実装の写しではない。実装のコードは読まない。

## 書く範囲

書くのは、前に何が起きたかで結果が変わる要件。変わらないように見えても、まず状態と操作で表せないかを考える。文言や一回の計算のように、状態にしても調べることが増えないものは書かない。書かなかったことは、理由と一緒に控えて報告する。

モデルは小さく分ける。分け方は、約束がどこまでまたがるかで決める。

| 関係 | 書き方 |
|---|---|
| 絡まない | 別々のモデル |
| 相手の結果だけが要る | 別々のまま、「支払いが成功した」「失敗した」を操作にする |
| 約束が両方にまたがる | 二つを import する小さなモデルを足し、またがる約束だけを書く（`.yml` に `observe` を書かない） |

変数の名前は、モデルをまたいで重ねない。import したときにぶつかる。引数に使う集合は、import したものも自分の名前で定義し直す（`pure val WHO = NAMES`）。

## 二つのファイル

`.quintael/models/<名前>.qnt`（モジュール名も同じ。一つのファイルに一つ。隣のファイルは `import seat as S from "./seat"` で読める）:

```quint
module seat {
  type Result = Quiet | Ok | Taken | NotYours
  pure val PEOPLE = Set("a", "b")
  var holder: str
  var result: Result

  action init = all { holder' = "", result' = Quiet }
  action take(who: str): bool =
    if (holder == "" or holder == who) all { holder' = who, result' = Ok }
    else all { holder' = holder, result' = Taken }
  action leave(who: str): bool =
    if (holder == who) all { holder' = "", result' = Ok }
    else all { holder' = holder, result' = NotYours }

  // 守る約束（AEL の invariant.taken_by_someone）
  val takenBySomeone = result == Taken implies holder != ""
  val someoneWaits = result == Taken
}
```

`.quintael/models/<名前>.yml`:

```yaml
operations:               # 外からできること。引数には、値を選ぶ集合の名前
  take: { who: PEOPLE }
  leave: { who: PEOPLE }
observe: [result]         # 外から見えるもの。変数か、その中の項目（last.result）
reaches: [someoneWaits]   # 探す中で一度は起きるはずのこと
# steps: 10               # 一つの手順の長さ
# samples: 20000          # 試す手順の数
```

## AEL に対応を書く

対応の正本は AEL。モデルで確かめる要件と性質の全部に、`verified_by` を書く。

```python
# .ael/seat.k
impl.Bind(ref.requirement("take_a_seat")) {
    verified_by = [impl.file(".quintael/models/seat.qnt"), impl.file(".ael/seat.k")]
}
impl.Bind(ref.invariant("taken_by_someone")) {
    verified_by = [impl.file(".quintael/models/seat.qnt", "takenBySomeone"), impl.file(".ael/seat.k")]
}
```

- 性質には、二つ目の引数に、モデルでの約束の名前だけを書く。
- **その要件が書かれているファイル自身も挙げる。** 要件の文が変わったことに気づくため。
- import される共通のファイルも、どれかの `verified_by` に挙げる。

## 書き方の決まり

- **操作はいつでもできるようにする。** 「ボタンが出ていないから押せない」と仮定しない。画面を開いたまま状況が変わることもある。できないときは、断る結果を返す。
- **操作の中で値を選ばない**（`nondet`、`oneOf`）。選ぶものは引数にする。
- 時間は「期限が過ぎる」のような操作にする。長さそのものはモデルに入らないので、控えに書く。
- 値の範囲は、ぶつかり合いが起きる最小にする。在庫が 1 個だと「2 個目が漏れる」穴は見えない。人は、取り合いに負ける人が出る数にする。
- `reaches` には、断られる場面や端の場面を入れる。一度も起きないなら、穴が無いことも信用できない。

## 照合

1. モデルを書いた文脈を持たない**別のエージェント**に、AEL の要件とモデルだけを渡し、次を挙げさせる。
   - モデルに無い要件
   - 要件に無いのにモデルが決めている振る舞い
   - 意味がずれている所（「以内」と「未満」、「誰でも」と「本人だけ」など）。それぞれ、食い違う具体的な手順を付ける
2. モデルの間違いなら直して、1 に戻る。
3. 要件が黙っている所をモデルが決めていたら、消さずに スキル quintael の「穴が出たら」で扱う。
4. 3 回直しても合わないなら、要件があいまいな合図。食い違う手順を見せて人に聞く。

## 次

**`quintael check` を流し、最後に出る「次」に従う。** `.yml` だけを変えたときは、モデルの名前を付けて `quintael check <名前>`（変わったと見分けられず、飛ばされるため）。 直した要件とモデルは、pin するまでエラーに出る。直していないものが混じっていたら、うっかり変えているので戻す。

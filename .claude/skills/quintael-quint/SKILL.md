---
name: quintael-quint
description: AEL の要件のうち状態や順番が絡むものを Quint のモデルに書く（あれば直す）。別の AI に AEL と照合させ、合うまで直す。quintael-ael の次に使う。
---

# Quint に書く

モデルは**要件**を動く形にしたもの。実装の写しではない。実装のコードは読まない（もう動いている製品を書き起こすときだけは別で、スキル quintael-capture に従う）。

## 書く範囲

書くのは、前に何が起きたかで結果が変わる要件。変わらないように見えても、まず状態と操作で表せないかを考える。文言や一回の計算のように、状態にしても調べることが増えないものは書かない。モデルにしない性質（`Invariant`）には、理由を AEL に書く。書かないと `check` がエラーにする。

```python
impl.Bind(ref.invariant("price_with_tax")) {
    unverified = [impl.Gap { reason = "一回の計算で決まり、状態が絡まない" }]
}
```

要件（`Requirement`）のうちモデルにしなかったものは、理由と一緒に控えて報告する。

モデルは小さく分ける。分け方は、約束がどこまでまたがるかで決める。

| 関係 | 書き方 |
|---|---|
| 絡まない | 別々のモデル |
| 相手の結果だけが要る | 別々のまま、「支払いが成功した」「失敗した」を操作にする |
| 約束が両方にまたがる | 二つを import する小さなモデルを足し、またがる約束だけを書く（テストケースは作られない） |

変数の名前は、モデルをまたいで重ねない。import したときにぶつかる。引数に使う集合は、import したものも自分の名前で定義し直す（`pure val WHO = NAMES`）。

## 書く形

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
  invariant takenBySomeone = result == Taken implies holder != ""
  // 一度は起きるはずの場面（AEL の requirement.take_a_seat）
  observation someoneWaits = result == Taken

  // 外からできること
  action step = { nondet who = PEOPLE.oneOf() any { take(who), leave(who) } }
}
```

- `step` には、名前を付けた集合から値を選ぶこと（`nondet`）と、操作を並べることだけを書く。条件や代入は操作の中に書く。

## AEL に対応を書く

対応の正本は AEL。モデルで確かめる要件と性質の全部に、`verified_by` を書く。

```python
# .ael/seat.k
impl.Bind(ref.requirement("take_a_seat")) {
    verified_by = [impl.file(".quintael/models/seat.qnt", "someoneWaits"), impl.file(".ael/seat.k")]
}
impl.Bind(ref.invariant("taken_by_someone")) {
    verified_by = [impl.file(".quintael/models/seat.qnt", "takenBySomeone")]
}
```

- 二つ目の引数には、モデルでの名前だけを書く。性質にはいつも成り立つ約束（`invariant`）、要件には一度は起きるはずの場面（`observation`）。場面が二つ以上なら `impl.file` を並べる。
- **要件のファイル自身を、その中の最初の一つに挙げる**（上の `impl.file(".ael/seat.k")`）。ファイルごとに一回でよい。どの要件の文が変わっても気づくため。
- import される共通のファイルも、どれかの `verified_by` に挙げる。

## 書き方の決まり

- **操作はいつでもできるようにする。** 「ボタンが出ていないから押せない」と仮定しない。画面を開いたまま状況が変わることもある。できないときは、断る結果を返す。
- **操作や `init` の中で値を選ばない**（`nondet`、`oneOf`）。引数にして、`step` で選ぶ。
- **変数や引数に、Quint の組み込みの名前を使わない**（`head`、`tail`、`to`、`next`、`item`、`size`、`length`、`keys`、`get`、`set`、`put`、`map`、`filter`、`select`、`contains`、`exists`、`range`、`indices`、`field`、`fields`、`with`、`in`、`fail`、`run`、`type` など）。`QNT101` で読めなくなる。今の版は `version`、行き先は `goal` のように言い換える。
- 時間は「期限が過ぎる」のような操作にする。長さそのものはモデルに入らないので、控えに書く。長さの大小で結果が変わるなら（2 秒と 3 秒のどちらが先か、など）、1、2、3 のような小さい目盛りで数え、時間がたつことを操作にする。
- 値の範囲は、ぶつかり合いが起きる最小にする。在庫が 1 個だと「2 個目が漏れる」穴は見えない。人は、取り合いに負ける人が出る数にする。
- 要件の場面には、断られる所や端の所を選ぶ。**人に聞いて決めた所も場面にする。**場面にしたものは、`generate` が作った手順に出てくれば、どれも一本はテストケースに入る。
- 「消し忘れると困る」のように、今の変数だけでは言えない場面は、そのための変数を足してよい。製品とは比べない。
- めったに起きない場面は、選ぶ値の集合を小さくする、続けて起きるだけの操作を一つにまとめる、で起きやすくする。`step` に同じ操作を二度並べても変わらない。一度も起きないなら、穴が無いことも信用できない。

## 照合

1. モデルを書いた文脈を持たない**別のエージェント**に、AEL の要件とモデルだけを渡し、次を挙げさせる。
   - モデルに無い要件
   - 要件に無いのにモデルが決めている振る舞い
   - 意味がずれている所（「以内」と「未満」、「誰でも」と「本人だけ」など）。それぞれ、食い違う具体的な手順を付ける
2. モデルの間違いなら直して、1 に戻る。
3. 要件が黙っている所をモデルが決めていたら、消さずに スキル quintael の「穴が出たら」で扱う。
4. 3 回直しても合わないなら、要件があいまいな合図。食い違う手順を見せて人に聞く。

## 次

**`quintael check` を流し、最後に出る「次」に従う。**直した要件とモデルは、pin するまでエラーに出る。直していないものが混じっていたら、うっかり変えているので戻す。

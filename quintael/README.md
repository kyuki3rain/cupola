# Quintael

やりたいことを、確かめられる要件と、どの言語の実装にも流せるテストに変える道具です。

[AEL](https://ael.sh) に要件を、[Quint](https://quint-lang.org) に動きのモデルを書き、モデルから公開の形式 [ITF](https://apalache-mc.org/docs/adr/015adr-trace.html) のテスト群を作ります。書くのは AI（スキルが助けます）、確かめてテストを作るのはコマンドで、コマンドは AI を使いません。

まだ npm には出していません。

## 流れ

新しく作るときも、仕様を変えるときも同じです。

```text
要件を AEL に書く → モデルを Quint に書く → quintael check → quintael pin → quintael generate → 人が見てコミット
```

1. 要件を AEL に書く（スキル `quintael-ael`）
2. 状態や順番が絡む所を Quint に書き、AEL と照合する（スキル `quintael-quint`）
3. `quintael check` で、約束が破れる手順を探す。要件が決まっていない所だったら、人に聞いて 1 に戻る
4. 仕様が固まったら `quintael pin` で「この内容で決まり」と記録する
5. `quintael generate` でテスト群を作る
6. 製品ごとの「つなぎ」を書いて、テスト群を流す（[見本](examples/replay.mjs)）

人が打っても AI に任せてもかまいません。AI には、スキル `quintael` が全体の手順と、人に聞く所を教えます。

`check` は、何も直していなければ全部通ります。要件かモデルを直すと、**直したものだけがエラーになり**、`pin` と `generate` まで済むと消えます。途中でコミットしても消えません。穴を探すのは、変わったモデルだけです（AEL の pin と比べます）。`ael pin` を直接打って確認を飛ばしたものも見つけられるように、**CI では `quintael check --all` で全部を調べます**。`.yml` は pin に入らないので、変えたときも `--all` か、名前を付けて `quintael check stock` を流します。直すつもりのないものがエラーに出たら、うっかり変えています。

## コマンド

| コマンド | すること |
|---|---|
| `quintael init` | AEL（公式のものを、チェックサムを確かめて `.quintael/bin/` へ）、設定、スキルを置く。あるものは書き換えない |
| `quintael check [モデル…]` | AEL、要件とモデルの対応、モデルの穴、pin、テスト群が古くないか、製品のテストを確かめる。何も書き換えない。モデルを書くと、変わっていなくてもそれだけを調べる。`--all` で全部 |
| `quintael pin` | 要件、対応、モデルの穴を確かめ、全部通ったときだけ記録する |
| `quintael generate [モデル…]` | テスト群を作る。今のテストは、正しければ残し、足りない分だけ足す。`--fresh` で一から選び直す。pin がまだなら止まる |

`quintael pin` は、確かめたあとに **`ael pin` をそのまま実行するだけ**です。記録されるもの（`.ael/ael.pins`）は、`ael pin` を直接打ったときと同じです。

要件の変更を認めるのは人で、コミットやレビューがその印です。AEL はコミットするまで「承認待ち」（`spec/readonly`）と言いますが、`quintael check` はエラーに数えません。

`.quintael/bin/` はコミットしません。CI でも `quintael init` を先に流します。

探し方は、`check` のフラグで一回だけ変えられます。モデルの設定もテスト群も変わりません。付けると、変わっていないモデルも調べます。

```sh
quintael check stock --steps 20 --samples 200000   # 長い手順を、たくさん
quintael check --seed random                       # 毎回違う手順を。使った種を出すので、--seed <数> で再現できる
```

## 設定

```yaml
# .quintael/config.yml
models: .quintael/models
tests: .quintael/tests
seed: 1              # random にすると毎回変わり、使った種を出力とテスト群に残す
test: npm test       # 省ける。check の最後に流す
```

モデルは `<名前>.qnt` と `<名前>.yml` の組です。例は [examples](examples) にあります。

- 隣のファイルを Quint の `import ... from "./名前"` で読み込めます。共通の定義だけのファイルに `.yml` は要りません。
- 二つのモデルにまたがる約束は、両方を import する小さなモデルに書きます。このモデルの `.yml` には `observe` を書きません。約束だけを確かめ、テスト群は作りません。

### 要件とモデルの対応

対応は AEL の `verified_by` に書きます。

```python
# .ael/stock.k
impl.Bind(ref.requirement("hold_then_buy")) {
    verified_by = [impl.file(".quintael/models/stock.qnt"), impl.file(".ael/stock.k")]
}
impl.Bind(ref.invariant("never_oversold")) {
    verified_by = [impl.file(".quintael/models/stock.qnt", "neverOversold"), impl.file(".ael/stock.k")]
}
```

- 性質（`Invariant`）には、モデルでの約束の名前を `purpose`（二つ目の引数）に書きます。
- **自分が書かれているファイルも挙げます。** AEL が pin するのは `verified_by` に挙げたファイルなので、こうすると要件の文が変わったことにも気づけます。
- import される共通のファイルも、どこかに挙げます。
- pin はファイル単位なので、要件のファイルはモデルごとに分けます（`.ael/stock.k` と `stock.qnt`）。

## テスト群

同じモデル、設定、種、前のテスト群、同じ版の Quintael からは、同じテスト群ができます。テスト群はコミットしておくのがお勧めです。前のテストを残す動きは、前のテスト群があって初めて効きます。

## 言えることと、言えないこと

- モデルをわざと少しずつ壊し、その違いが見える手順をテストにします。言えるのは「**用意した壊し方のうち、これだけを見つける**」ことです。見つけられない壊し方は `generate` が全部出します。
- 穴が見つからないことは、証明ではありません。決めた回数だけ手順を試した結果です。
- モデルに書かなかったこと（時間の長さ、速さ、見た目など）は、テスト群では守れません。

対応している環境は、macOS と Linux です。ほかでは AEL を自分で入れ、環境変数 `QUINTAEL_AEL` で場所を教えてください。

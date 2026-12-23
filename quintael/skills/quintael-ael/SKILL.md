---
name: quintael-ael
description: 決まった要件・守る性質・設計の理由を AEL（.ael/）に書く、または直す。Quintael の最初の段。
---

# AEL に書く

`.ael/` は要件の正本。書き方は道具に聞く。覚えている文法で書かない。

```sh
.quintael/bin/ael-* doc authoring            # 書き方の手引き
.quintael/bin/ael-* doc Requirement Invariant Component impl.Bind
.quintael/bin/ael-* skill show init          # まだ .k ファイルが無いとき
.quintael/bin/ael-* inspect --kind requirement   # 今あるもの
```

## 何をどこに書くか

| 書くもの | 種類 |
|---|---|
| 誰が何をして、何が起きるか | `Requirement` |
| どの順番で何をしても、いつも成り立つこと | `Invariant` |
| 選んだことと、選ばなかった案とその理由 | `Decision` |
| 製品の部品と、してはいけない依存 | `Component` |

- 渡された要件の文を一つずつ追い、どれがどの項目になったかを確かめる。要件に無いことは足さない。
- 一つの項目に一つのこと。「〜し、かつ〜」は分ける。
- `Invariant` は、破れたかどうかを外から見て言える文にする。
- 設計がまだなら、製品全体を一つの `Component` として置く。`Invariant` の `scope` は、それを守る部品にする。
- 部品の側にも、満たす要件を `satisfies`、守る性質を `preserves` に書く。`scope` だけでは AEL が通さない。
- 値（15 分、2 個まで、など）は文に書く。モデルに入らない値も、ここには残る。
- 要件のファイルは、モデルごとに分ける（`stock.qnt` で確かめるものは `.ael/stock.k`）。記録（pin）がファイル単位なので、混ぜると関係ない要件までエラーになる。
- 「状態が絡まない」とすぐに決めない。「管理者だけが消せる」も、誰が管理者かを状態に持てば、外された直後のことまで調べられる。文言や一回の計算のように、状態にしても調べることが増えないものだけを外す。
- モデルとの対応（`verified_by`）は、次の段でモデルと一緒に書く。

## 直すとき

- 先に、変わる項目を `inspect` で読む。理由（`Decision`）と食い違うなら、直す前に人に知らせる。
- 約束を**緩める**変更（`Invariant` や `Requirement` を消す、条件を足す、範囲を狭める）は、理由を添えて人に見せ、認めてもらってから進む。
- 頼まれていない要件の文は変えない。`.quintael/bin/ael-* diff` で、変えたものを確かめる。
- 直すと `quintael check` は、直したファイルをエラーに出す。慌てて消さない。モデルの見直しと pin まで済めば消える。
- 認めるのは人で、コミットかレビューがその印。`--allow-spec-edit` は付けない。

## 次

**スキル quintael-quint を実行する。** 言い回しだけを直したときも、モデルが合っているかをそこで見直す。状態で表せる要件が一つも無いときだけ、飛ばして `quintael check` を流す。

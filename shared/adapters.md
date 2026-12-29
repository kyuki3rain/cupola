# ケースと PR の置き場所（アダプターの約束 v1）

ケースと PR をどこで管理するかは、設定で選ぶ。Cupola と Bessemer の核が知るのは、下の2つの概念と7つの操作だけ。

```yaml
cases: github                              # ケースの置き場所
pulls: github                              # PR の置き場所
```

| 書き方 | ケース | PR |
|---|---|---|
| `local`（書かない時） | 道具のフォルダの `cases/<番号>.md` | PR を作らず、手元のベースブランチに直接マージする |
| `github` | Issue | Pull Request。`gh` を使う（`gh auth login` まで） |
| それ以外 | そのままコマンドとして動かす。例: `cases: npx @someone/cupola-notion --db 仕事` | 同じ。例: `pulls: python3 tools/gitlab.py` |

2つは別々に選べる（ケースは Notion、PR は GitHub、など）。どちらも、正は選んだ場所の一つだけで、写しは持たない。Cupola は、プロジェクトごとに `pulls:` を変えられる。

## 概念

**ケース:** 人が欲しいもの一つ。GitHub の Issue、Jira のチケット、Notion のページ。

| 欄 | 中身 |
|---|---|
| `id` | 英数字とハイフン（`38`、`ABC-12`）。エピックと枝の名前に入る。長い id しか無いサービスでは、短い番号の欄を使う |
| `title` | 題名 |
| `url` | 人が開ける住所。どこのケースかも、これで見分ける |
| `text` | `# 題名` から始まる中身（[formats](README.md) の「ケース」） |
| `open` | まだ終わっていなければ `true` |
| `comments` | 後から書き足されたもの。`{ by, at, text }` の並び。無くてもよい |

**PR:** 一つの枝を、ベースブランチに入れる頼み。GitLab の Merge Request も同じ。一つの枝に一つ。

| 欄 | 中身 |
|---|---|
| `state` | `open`、`merged`、`closed` |
| `head` | 相手の側で見えている、枝の先頭のコミット |
| `url` | 人が開ける住所 |
| `blocked` | 今は入れられない訳（検査待ち、レビュー待ち）。入れられるなら書かない |

## 操作

`<コマンド> <操作>` で動かす。渡すものは標準入力の JSON、答えは標準出力の JSON。フォルダは、ケースなら監視塔かアプリの根、PR ならそのリポジトリ。断る時は、訳を標準エラーに書いて 0 以外で終わる。訳はそのまま人に見せる。

| 操作 | 渡すもの | 答え | すること |
|---|---|---|---|
| `cases.list` | `{}` | `[{ id, title, url }]` | まだ終わっていないケースを、古い順に |
| `cases.read` | `{ id }` | `{ id, title, url, text, open, comments? }` | 終わったものも読める |
| `cases.add` | `{ title, text }` | `{ id, title, url }` | 新しく置く |
| `cases.close` | `{ id, note }` | 無し | 解決したので閉じ、`note` を残す。もう閉じていれば何もしない |
| `pulls.read` | `{ branch }` | `{ state, head, url?, blocked? }` か `null` | その枝の PR。開いているもの、入ったもの、閉じたものの順に選ぶ |
| `pulls.open` | `{ branch, base, title, body }` | `pulls.read` と同じ | 作る。もう開いていれば、題名と本文を新しくする。人が本文に書き足したものは消さない |
| `pulls.merge` | `{ branch, head, message }` | 無し | 先頭が `head` のままなら入れる。変わっていれば断る |

- アダプターは何も覚えない。いつも相手に聞いて答える。
- 枝を `origin` に送るのと、入った後で手元のベースブランチを進めるのは、道具の側がする。
- 知らない操作は断る。約束に操作が増えても、今あるアダプターはそのまま動く。

## 書く

[samples/adapter.mjs](samples/adapter.mjs) は、ケースを一つの JSON ファイルに置く40行ほどの見本。`load` と `save` をサービスの API に替えれば、そのサービスのアダプターになる。言語は問わない。鍵は、設定に書かずに環境変数で渡す。

```sh
echo '{}' | node adapter.mjs ../cases.json cases.list
```

## 道具に入れる

[adapters.ts](adapters.ts) に、型（`Cases` と `Pulls`）、コマンドを動かす部品、GitHub のアダプターがある。ほかのファイルに頼らないので、そのまま写して使う。道具が自分で書くのは、`local` の置き場所と、設定を読んでどれかを選ぶ所だけ。

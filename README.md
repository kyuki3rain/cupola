# Cupola

> **0.4 を作り直している途中です（alpha）。**

Cupola は、ころにとって気持ちのいい開発フローを定式化したものです。人が欲しいことはケースとして受け、AI がエピック（振る舞いの差分とテスト）に解釈し、プロトタイプを手元で触ってレビューし、リファクターしてからメインに入れます。

0.4 の Cupola は小さな CLI です。常設するのは人が立てた Claude Code のセッションで、セッションがファイルとブランチを読んでコマンドを選びます。CLI がセッションを起こすことはありません。

## コマンド

| コマンド | すること |
|---|---|
| `cupola case "<言葉>"` | ケースを置く。置いたら書き換えない（省くと標準入力から） |
| `cupola epic <ケース番号> <短い名前>` | エピックのブランチ `epic/<番号>-<名前>` とワークツリーを作る。push が先に通った方だけが成功する（ほかが先なら終了コード 3） |
| `cupola epic` | ワークツリーで打つ。振る舞いの差分・`epic.md`・`scenarios.md` を最初のコミットにしてエピックにし、下書き PR を開く |
| `cupola test [エピック]` | 振る舞いの examples・エピックのシナリオ・製品自身のテスト（設定の `test`）を流し、red / green を出す |
| `cupola try [エピック] [--port N]` | エピックのワークツリーでプロトタイプを立てる |
| `cupola review [エピック] -c "…" [--scenario N]` | レビューコメントを積む |
| `cupola review [エピック] -a` / `-r` | approve / request changes でレビューを閉じる（`-c` で言葉を添えられる） |
| `cupola wait [エピック]` | 今の作りに閉じたレビューがあれば、そのラウンドをすぐ出す。無ければ例が全部通ることを確かめ、プロトタイプならレビューが閉じるまで、リファクター後なら下書きを外してマージまで待つ。時間の制限（`timeouts.wait`）が来たら終了コード 2 |
| `cupola merge [エピック]` | approve 済みで green のエピックをベースブランチにマージする。マージの時機は人が決める |

エピックはワークツリーの中では省けます。`3-todo-filter`、`epic/3-todo-filter`、ケース番号 `3` のどれでも指せます。

## 流れ

1. 人の一言から、AI が足りない所を少し聞いて揃え、`cupola case` でケースにする。ローカルモードでは `.cupola/queue.md` の最後に並び、AI が並べ替える。
2. セッションが `cupola epic <ケース> <名前>` でブランチを取り、そのワークツリーで振る舞いの差分と `scenarios.md` を書いて `cupola epic` を打つ。このコミットがエピックで、以後書き換えない。
3. AI がプロトタイプを作り、`cupola test` で green にし、`brief.md` を書いてコミットし、`cupola wait` で待つ。
4. 人が `cupola try` で触り、ブリーフを読み、`cupola review` で返す（GitHub モードでは PR のレビューでもよい）。
5. request changes なら、`wait` が出したレビューコメントを AI が振り分けて直し、ブリーフに振り分けを書いて、もう一度 `wait`。
6. approve なら、AI が同じブランチでリファクターし、`cupola wait` で green を確かめて下書きを外し、マージの合図を待つ。
7. 人の合図で `cupola merge`。

## スキル

段ごとに AI へ渡す指示は `skills/` にあります。セッションはサブエージェントにこれを渡してエピックを進めます。

| スキル | 使うとき |
|---|---|
| `cupola-case [最初の一言]` | 人の一言からケースを一緒に作って置くとき |
| `cupola-epic [ケース番号]` | ケースからエピック（振る舞いの差分・例・シナリオ）を作るとき |
| `cupola-prototype [エピック]` | エピックを封じた後、例が全部通るプロトタイプを作ってレビューに出すとき |
| `cupola-fix [エピック]` | request changes で返ってきたレビューコメントを振り分けて直すとき |
| `cupola-refactor [エピック]` | approve の後、見える振る舞いを変えずに作り直すとき |

引数はどれも任意です。無ければ、ケースは着手順から、エピックは今いるワークツリーから当て、当たらないときだけ聞きます。

## 設定

`.cupola/config.yaml`:

```yaml
mode: local          # local か github
base: develop        # エピックが始まり、入るブランチ。省くと origin の既定ブランチ（無ければ main）
driver: http         # http / stdio / web
start: node server.js   # 立ち上げ方。http と web には PORT を渡す。stdio は examples の args を後ろに付ける
try: npm run dev     # cupola try で立てるもの。省くと start
test: npm test       # 製品自身のテスト。cupola test が振る舞いの例と一緒に流し、終了コード 0 で通ったとみる
timeout: 10m         # どのコマンドもこの時間で止まる（省くと 10m）。try は止まるだけ、wait は終了コード 2
timeouts:            # コマンドごとに変えたいときだけ書く
  test: 30m
```

## ケース

ケースの欄は「何をしたいか」「誰がどこで使うか」「今どう困っているか」「どうなれば解決か」で、どれも任意です。人が直接書くときも、埋められる所だけ埋めます。ひな形は GitHub モードなら `templates/case.yml` を `.github/ISSUE_TEMPLATE/` に、ローカルモードなら `templates/case.md` を写して `cupola case < case.md` で置きます。

## ファイル

Cupola のファイルはすべて `.cupola/` にあります。

```
.cupola/
  config.yaml
  cases/<番号>.md          ローカルモードのケース（ベースブランチ）
  queue.md                 ローカルモードの着手順（ベースブランチ）
  behaviors/<入口>/<名前>.yaml
  epics/<番号>-<名前>/
    epic.md                元のケースと予約した入口（Cupola が書く）
    scenarios.md           シナリオの一覧
    brief.md               ブリーフ
    reviews/               レビュー（一件ずつ言葉のまま。入口を問わない）
  worktrees/<番号>-<名前>/   エピックごとのワークツリー（git には入らない）
```

人が出すケースと着手順はモードに従います。GitHub モードでは Issue とボードが正本です。レビューはモードに関わらずエピックのブランチの `reviews/` が正本で、`cupola review` も PR のレビューもそこへの入口です。AI が書くもの（epic.md・brief.md・scenarios.md・振る舞い）はモードに関わらずエピックのブランチに置きます。状態はファイルとブランチから毎回計算し、どこにも保存しません。

### 振る舞い

「条件 → 結果」の組で、examples がそのテストです。`before` はその前に与える入力の列です。

```yaml
label: タスクを完了にする
condition: ある番号のタスクに done を送ったとき
result: そのタスクの done を送った値にして返す
examples:
  - name: 牛乳を完了にする
    before:
      - { method: POST, path: /todos, body: { title: 牛乳 } }
    input: { method: PATCH, path: /todos/1, body: { done: true } }
    output: { status: 200, body: { id: 1, title: 牛乳, done: true } }
```

| driver | input | output |
|---|---|---|
| http | `method`・`path`・`body`・`headers` | `status`・`body`・`headers`（書いた項目だけ比べる） |
| stdio | `args`・`stdin` | `stdout`・`stderr`・`exit`（前後の空白は除いて比べる）。HOME は例ごとに空のディレクトリ |
| web | `goto`・`do`（`click` / `fill: [欄, 値]` / `check` / `uncheck` / `press`） | `see`・`not_see`（Playwright で確かめる） |

例はそれぞれ新しく立てたコンポーネントで流します。

### シナリオ

`scenarios.md` は番号付きの行と、字下げした手順の行です。手順は振る舞いの例で、一つのコンポーネントの上で順に流します。

```markdown
1. 足したタスクを完了にする
   - post-todos/add: 牛乳を足す
   - patch-todo/complete: 牛乳を完了にする
```

### ブリーフ

`brief.md` には「AI が決めた所」「シナリオで通らない振る舞い」「レビューコメントの振り分け」の三つの見出しを置きます。GitHub モードでは PR の本文に映ります。

## GitHub モード

`gh`（`gh auth login` 済み）を使います。ケースは Issue です。PR はブリーフを本文に映す窓で、状態コメントを一つだけ置き、段が変わったときだけ書き換えます。PR に付いた人のレビュー（コメント・approve・request changes、行へのコメント）は `cupola wait`・`cupola review`・`cupola merge` が見つけ次第 `reviews/` に取り込みます。`cupola review` は `reviews/` に書くだけで PR には書きません。自分の PR には GitHub が approve / request changes をさせないので、一人のときにレビューを閉じるのは `cupola review -a` / `-r` です。

## 開発

```sh
npm install
npm test          # node --test（Node 22.18 以上）
npm run typecheck
npm run lint
```

## License

[Apache-2.0](LICENSE)

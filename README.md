# Cupola

> **0.4 を作り直している途中です（alpha）。**

Cupola は、**文書を中心にした開発手法**と、**プロトタイプで進めるレビュー手法**を組み合わせた開発フローです。二つは独立していて、文書だけでつながります。

0.4 の Cupola は小さな CLI です。常設するのは人が立てた Claude Code のセッションで、セッションがファイルとブランチを読んでコマンドを選びます。CLI がセッションを起こすことはありません。

## 考え方

| | 開発手法 | レビュー手法 |
|---|---|---|
| 問い | 文書どおりに動くか | その文書は、人が欲しいものか |
| 中心 | シナリオと振る舞い | プロトタイプ |
| 確かめるのは | 受け入れテスト | 触った人 |
| 残るもの | 文書・テスト・実装 | 文書への直し |

**開発手法:** シナリオと振る舞いが文書で、振る舞いの例とシナリオが受け入れテストになります。実装は文書に従います。

**レビュー手法:** 文書を受け取り、人が合意した文書を返します。文書を全部読んで合意するのは難しいので、人は動くプロトタイプを触って合意します。封じたエピックは AI の仮の解釈で、レビューが終わって初めて合意した文書になります。

食い違いは、間を取らずに、種類ごとに勝つ側を決めておきます。

| 食い違い | 勝つ側 |
|---|---|
| 人が触って合意した挙動と、AI が書いた文書 | 挙動。文書を直し、直した所を人に見せる |
| 人が触って合意した挙動と、人の言葉（ケース・レビューコメント） | 決めつけず、人に聞く |
| 人が触っていない挙動と、文書 | 文書。実装を直す |

合意の根拠はプロトタイプの挙動で、コードではありません。本実装でプロトタイプのコードを使うのは近道なので、使っても、直しても、捨ててもかまいません。

## コマンド

| コマンド | すること |
|---|---|
| `cupola case "<言葉>"` | ケースを置く。置いたら書き換えない（省くと標準入力から） |
| `cupola epic <ケース番号> <短い名前>` | エピックの二つのブランチと、プロトタイプのワークツリーを作る。push が先に通った方だけが成功する（ほかが先なら終了コード 3） |
| `cupola epic` | ワークツリーで打つ。振る舞いの差分・`epic.md`・`scenarios.md` を最初のコミットにしてエピックにする |
| `cupola test [エピック]` | 振る舞いの examples・エピックのシナリオ・製品自身のテスト（設定の `test`）を流し、red / green を出す |
| `cupola try [エピック] [--port N]` | 手元で立てて触る。エピックを指すと今の作業中のもの、省くと今いるワークツリーのもの。止めるまで動く |
| `cupola review [エピック] -c "…" [--scenario N]` | レビューコメントを積む |
| `cupola review [エピック] -a <版>` | 触った版を approve する。版は `cupola try` が出す。そのあとに新しいコミットが積まれていたら通らない |
| `cupola review [エピック] -r` | request changes でレビューを閉じる（`-a` にも `-r` にも `-c` で言葉を添えられる） |
| `cupola wait [エピック]` | 今の作りに閉じたレビューがあれば、そのラウンドをすぐ出す（approve なら、先に合意した文書を `epic/` に移す）。無ければ、例が全部通ることと、変えた文書の理由がブリーフにあることを確かめ、プロトタイプならレビューが閉じるまで、本実装ならマージまで待つ。時間の制限（`timeouts.wait`）が来たら終了コード 2 |
| `cupola merge [エピック]` | 本実装が済んで green のエピックをベースブランチにマージする。マージの時機は人が決める |

エピックはワークツリーの中では省けます。`3-todo-filter`、`epic/3-todo-filter`、`prototype/3-todo-filter`、ケース番号 `3` のどれでも指せます。

## 流れ

1. 人の一言から、AI が足りない所を少し聞いて揃え、`cupola case` でケースにする。ローカルモードでは `.cupola/queue.md` の最後に並び、AI が並べ替える。
2. セッションが `cupola epic <ケース> <名前>` でブランチを取り、`prototype/` のワークツリーで振る舞いの差分と `scenarios.md` を書いて `cupola epic` を打つ。このコミットがエピックで、レビューに出す版になる。
3. AI が同じワークツリーでプロトタイプを作り、`cupola test` で green にし、`brief.md` を書いてコミットし、`cupola wait` で待つ。
4. 人が `cupola try` で触り、ブリーフを読み、`cupola review` で返す（GitHub モードでは PR のレビューでもよい）。
5. request changes なら、`wait` が出したレビューコメントを AI が振り分け、プロトタイプと文書を直し、理由をブリーフに書いて、もう一度 `wait`。
6. approve なら、`wait` が合意した文書だけを `epic/` に移す。AI がそこで文書を仕上げ、文書から本実装し、`cupola wait` でマージの合図を待つ。
7. 人の合図で `cupola merge`。プロトタイプは消える。

### 二つのブランチ

| ブランチ | 入るもの | 行き先 |
|---|---|---|
| `epic/<番号>-<名前>` | 合意した文書と本実装。合意するまでは空 | ベースブランチ |
| `prototype/<番号>-<名前>` | 合意する前の文書とプロトタイプ | マージしない。エピックのマージ後に消す |

合意しているかどうかは、`epic/` に文書があるかどうかで決まります。合意するまで `epic/` には何も書きません（プロトタイプがベースブランチを取り込んだら、Cupola が `epic/` も同じ所まで進めます）。

移るのは `.cupola/behaviors/` と `.cupola/epics/<エピック>/` だけなので、本実装は red から始まります。本実装の間もプロトタイプは残り、合意した挙動の見本として並べて動かせます。approve されていないコミットや未コミットの変更がプロトタイプにあれば、マージの後も消しません。

封じた後（本実装では合意した後）に変わった振る舞いは、Cupola が差分から一覧を出し、PR の本文と `cupola try` に添えます。理由がブリーフに無い変更があると、`cupola wait` は人に渡しません。

## スキル

段ごとに AI へ渡す指示は `skills/` にあります。セッションはサブエージェントにこれを渡してエピックを進めます。

| スキル | 使うとき |
|---|---|
| `cupola-case [最初の一言]` | 人の一言からケースを一緒に作って置くとき |
| `cupola-epic [ケース番号]` | ケースからエピック（振る舞いの差分・例・シナリオ）を作るとき |
| `cupola-prototype [エピック]` | エピックを封じた後、例が全部通るプロトタイプを作ってレビューに出すとき |
| `cupola-fix [エピック]` | request changes で返ってきたレビューコメントを振り分け、作りと文書を直すとき |
| `cupola-build [エピック]` | approve の後、合意した文書から本実装するとき |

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
timeout: 10m         # try のほかのコマンドはこの時間で止まる（省くと 10m）。wait は終了コード 2
timeouts:            # コマンドごとに変えたいときだけ書く。try はここに書いたときだけ時間で止まる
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
    epic.md                元のケース（Cupola が書く）
    scenarios.md           シナリオの一覧
    brief.md               ブリーフ
    reviews/               レビュー（一件ずつ言葉のまま。入口を問わない）
  worktrees/<番号>-<名前>/             文書と本実装のワークツリー（git には入らない）
  worktrees/<番号>-<名前>-prototype/   プロトタイプのワークツリー（同じ）
```

人が出すケースと着手順はモードに従います。GitHub モードでは Issue とボードが正本です。レビューはモードに関わらず、レビューされたブランチの `reviews/` が正本（approve で文書と一緒に `epic/` に移る）で、`cupola review` も PR のレビューもそこへの入口です。AI が書くもの（epic.md・brief.md・scenarios.md・振る舞い）はモードに関わらず、合意までは `prototype/`、合意してからは `epic/` に置きます。状態はファイルとブランチから毎回計算し、どこにも保存しません。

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

`brief.md` には「AI が決めた所」「シナリオで通らない振る舞い」「レビューコメントの振り分け」の三つの見出しを置きます。合意のあとに文書を直したら、「合意のあとに直した所」を足して理由を書きます。GitHub モードでは PR の本文に映ります。

## GitHub モード

`gh`（`gh auth login` 済み）を使います。ケースは Issue です。PR は二つで、プロトタイプの PR は `epic/` に向けた下書き（マージせず、approve で閉じる）、本実装の PR はベースブランチに向けて、マージの合図を待つときに開きます。PR はブリーフを本文に映す窓で、状態コメントを一つだけ置き、段が変わったときだけ書き換えます。PR に付いた人のレビュー（コメント・approve・request changes、行へのコメント）は `cupola wait`・`cupola review`・`cupola merge` が見つけ次第 `reviews/` に取り込みます。`cupola review` は `reviews/` に書くだけで PR には書きません。自分の PR には GitHub が approve / request changes をさせないので、一人のときにレビューを閉じるのは `cupola review -a <版>` / `-r` です。

## 開発

```sh
npm install
npm test          # node --test（Node 22.18 以上）
npm run typecheck
npm run lint
npm run model     # 流れのモデル（spec/flow.qnt）を Quint でランダムに試す
```

`spec/flow.qnt` は、一つのエピックが封じてからマージされるまでの流れのモデルです。人・AI・PR の操作をいろいろな順番で起こし、「合意するのは確かめた版だけ」「合意するのは人が触った版だけ」「マージするのは green で、文書の変更に理由がある版だけ」「レビューは消えない」が破れる手順を探します。流れを変えるときはモデルも直し、見つかった手順は `test/promises.test.ts` に本物のコマンドのテストとして足します。

## License

[Apache-2.0](LICENSE)

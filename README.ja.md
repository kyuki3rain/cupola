# Cupola

[English](README.md) | 日本語

> **0.4 を作り直している途中です（alpha）。**

Cupola は、人が欲しいものを、**三つの合意**で製品にする開発フローです。小さな CLI と、AI に渡すスキルでできています。

| | 合意 | 人がすること | AI がすること |
|---|---|---|---|
| 1 | **ユースケース**: 欲しいのはこれか | ラフなプロトタイプを触る | ケースから少しのシナリオとプロトタイプを作る |
| 2 | **ふるまい**: どんなときも破らない約束は何か | 使い心地が変わる問いにだけ答える | 約束を [Quintael](https://github.com/kyuki3rain/quintael) で書き、穴を探し、テストケースを作る |
| 3 | **仕上がり**: 本物はこれでよいか | マージするそのものを触る | プロトタイプのコードを見ずに、テストから本実装する |

- 人は文書を読んで承認しません。触って決め、触っても分からない所だけ聞かれます。
- ふるまいのステージは、人に聞くことが無ければ人を呼ばずに通ります。
- 人の言葉は、書き換えずに全部記録します。AI が「どのステージから直すか」を振り分けるまで、先へは進みません。
- 前に決めた約束を緩めるときは、必ず人の了解をもらいます。
- いつマージするかは人が決めます。

## 入れ方

```sh
npm install -D @kyuki3rain/cupola github:kyuki3rain/quintael
npx cupola init --language ja     # 設定のテンプレートと、スキル（.claude/skills/）を置く
npx quintael init --language ja   # AEL と、Quintael のスキルを置く
```

`.cupola/config.yaml` を製品に合わせ、`node_modules` のほかを全部コミットしてベースブランチにマージします。Node 26 以上が要ります（Cupola だけなら 22.18 以上）。画面のある製品では `npm install -D playwright` と `npx playwright install chromium` も要ります。

あとは Claude Code に「〜したい。ケースにして」と言うところから始まります。

## 流れ

1. 人の一言から、AI が足りない所を少し聞いてケースにする（`cupola case`）。
2. AI がスコープ（入れるもの、入れないもの、分けるかどうか）を人に 1 回だけ確認してから、シナリオとラフなプロトタイプを作り、`cupola wait` で出す。人は `cupola try` で触り、`cupola review` で返す。会話で返してもよく、AI がその言葉のまま記録する。
3. 合意すると、文書だけが本実装のブランチに移る。AI がふるまいを詰め、要れば `cupola ask` で聞き、`cupola settle` で固定する。
4. AI がテストを先に書いて本実装し、もう一度出す。人は本物を触って合意する。
5. 人の合図で `cupola merge`。プロトタイプは消える。

どのステージでも、人の言葉が届けば AI が `cupola sort` で振り分け、要る所まで戻ります。戻ったステージから先の合意は、取り直しになります。合意したあとにコミットが増えたとき、ベースブランチが進んだときも同じです（ケースが増えただけなら、そのまま）。

途中で別のセッションに替わっても、`cupola status` が「今どこで、次は何か」を出します。

## コマンド

人が使うもの:

| コマンド | すること |
|---|---|
| `cupola case "<言葉>"` | ケースを置く。置いたら書き換えない（省くと標準入力から） |
| `cupola try [エピック] [--port N]` | 手元で立てて触る。ポートは、空いていれば毎回同じ。止めるまで動く |
| `cupola review [エピック] -c "…" [--scenario N]` | 気づいたことを伝える |
| `cupola review [エピック] -r [-c "…"]` | 直してほしいと伝える |
| `cupola review [エピック] -a <バージョン> [-c "…"]` | 触ったバージョンに合意する。バージョンは `cupola try` が出す。もっと新しいバージョンがあれば通らない（添えた言葉は残る） |
| `cupola answer <番号> "<答え>" [-e エピック]` | 問いに答える。約束を緩めてよいかの問いは `--yes` か `--no` |
| `cupola status [エピック]` | 今どこで、次は何か。エピックの外で省くと、進んでいるもの全部 |
| `cupola merge [エピック]` | 合意した仕上がりをベースブランチにマージする |

AI が使うもの（エピックのワークツリーで打つ）:

| コマンド | すること |
|---|---|
| `cupola epic <ケース番号> <短い名前>` | 二つのブランチと、プロトタイプのワークツリーを作る。ほかのセッションが先なら終了コード 3 |
| `cupola epic` | 書いたシナリオをエピックにする |
| `cupola test [エピック]` | プロトタイプではシナリオと、何が壊れるかを知るためだけに製品のテスト。本実装では例・シナリオ・製品のテストで、全部通る必要がある |
| `cupola wait [エピック]` | バージョンを確かめて出し、人を待つ。AI がすることがあれば、すぐそれを出して終わる。タイムアウトは終了コード 2 |
| `cupola sort <none / use-case / behavior / finish> -n <件数> -c "…"` | 人の言葉を振り分ける。件数は読んだ数で、増えていたら止まる |
| `cupola ask "<問い>" [--option "…"]… [--loosens]` | 人に聞く。`--loosens` は約束を緩めてよいかの問い |
| `cupola withdraw <番号> -c "<理由>"` | 要らなくなった問いを取り下げる |
| `cupola settle [--keeps / --loosens]` | ふるまいを確かめて固定する。前に決めた要件を書き換えていたら、緩めたかどうかを言うまで止まる |
| `cupola reopen -c "<理由>"` | 固定したふるまいを直しに戻る |

エピックはワークツリーの中では省けます。`3-todo-filter`、`epic/3-todo-filter`、ケース番号 `3` のどれでも指せます。

## 二つのブランチ

| ブランチ | 入るもの | 行き先 |
|---|---|---|
| `prototype/<番号>-<名前>` | シナリオとラフなプロトタイプ | マージしない。エピックのマージ後に消す |
| `epic/<番号>-<名前>` | シナリオ・ふるまい・本実装。ユースケースに合意するまでは空 | ベースブランチ |

ユースケースに合意すると、`.cupola/behaviors/` と `.cupola/epics/<エピック>/` だけが `epic/` に移ります。最初の合意のときは、立て方が分かった `config.yaml` も一緒に移ります。ユースケースのステージに戻ると、文書だけが逆に移ります（本実装のコードは `epic/` に残ります）。

## スキル

| スキル | 使うとき |
|---|---|
| `cupola-case [最初の一言]` | 人の一言からケースを作る |
| `cupola-epic [ケース番号]` | ケースからシナリオを書き、エピックを始める |
| `cupola-prototype [エピック]` | ラフなプロトタイプを作って触ってもらう |
| `cupola-behavior [エピック]` | ふるまいを詰めて固定する |
| `cupola-build [エピック]` | テストから本実装し、触ってもらう |
| `cupola-sort [エピック]` | 届いた言葉を振り分ける |

### 開発用ビルドだけのもの

バージョンに `-beta.1` などが付くビルド（例: `0.4.0-beta.1`）には、スキル `cupola-feedback` とコマンド `cupola feedback` も入っています。マージのあとか、Cupola のせいだと示せる問題が起きたときに、AI が Cupola へのフィードバック（手戻りの回数、良かったところ、困ったところ）を提案します。全文を見せ、OK をもらったときだけ、あなたの GitHub アカウントでこのリポジトリの公開の Issue にします。提案が要らなければ `.claude/skills/cupola-feedback/` を消してください。正式版にはどれも入っていません。正式版に替えたときは、`npx cupola init --renew-skills` がスキルを消します。

## 設定

`.cupola/config.yaml`:

```yaml
language: ja         # 人が読むものを書く言語（省くと en）
mode: local          # local か github
base: develop        # エピックが始まり、マージされるブランチ。省くと origin の既定ブランチ（無ければ main）
driver: http         # http / stdio / web
start: node server.js   # 立ち上げ方。http と web には PORT を渡す。stdio は examples の args を後ろに付ける
try: npm run dev     # cupola try で立てるもの。省くと start
test: npm test       # 製品自身のテスト。本実装の cupola test が一緒に流し、終了コード 0 で通ったとみる
check: npx quintael check   # ふるまいの確かめ。省くと、.ael/ があるときにこれを流す
generate: npx quintael generate   # テストケース作り。cupola settle が流し、差が出たら止まる。省くと、.quintael/ があるときにこれを流す
timeout: 10m         # try のほかのコマンドはこの時間で止まる（省くと 10m）。wait は終了コード 2
timeouts:            # コマンドごとに変えたいときだけ書く。try はここに書いたときだけ時間で止まる
  test: 30m
```

`language` は、人が読むもの全部に効きます。コマンドの出す文と、Cupola が作る PR や Issue の文は、英語と日本語（`ja`）があり、ほかの言語なら英語になります。会話、問い、シナリオ、ブリーフのように AI が書くものは、どの言語でも設定どおりです。スキルはいつも英語です。Quintael には自分の設定（`.quintael/config.yml` の `language` と `ael-language`）があります。

`start` は、前面で動き続け、環境変数 `PORT` で待ち受けるものにします。Astro なら `npm run dev -- --port $PORT --ignore-lock`、Vite なら `npm run dev -- --port $PORT --strictPort` です。

## ケース

ケースの欄は「何をしたいか」「誰がどこで使うか」「今どう困っているか」「どうなれば解決か」で、どれも任意です。人が直接書くときも、埋められる所だけ埋めます。テンプレートは GitHub モードなら `templates/case.ja.yml` を `.github/ISSUE_TEMPLATE/` に、ローカルモードなら `templates/case.ja.md` をコピーして `cupola case < case.md` で置きます。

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
    log/                   記録（人の言葉と、それをどうしたか。一件ずつ）
  worktrees/<番号>-<名前>/             ふるまいと本実装のワークツリー（git には入らない）
  worktrees/<番号>-<名前>-prototype/   プロトタイプのワークツリー（同じ）
```

今どのステージか、何に合意したか、どの問いが残っているかは、`log/` とブランチから毎回計算し、どこにも保存しません。ふるまい（要件・モデル・テストケース）は `.ael/` と `.quintael/` にあります。

### 手順の例

シナリオの手順になる、入力と出力の組です。`before` は、例を一つだけで流すときに先に与える入力の列です。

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


### シナリオ

`scenarios.md` は番号付きの行と、字下げした手順の行です。手順は上の例を指し、一つの動いている製品の上で順に流します。

```markdown
1. 足したタスクを完了にする
   - post-todos/add: 牛乳を足す
   - patch-todo/complete: 牛乳を完了にする
```

### ブリーフ

`brief.md` は、触る前に人がざっと読むものです。AI が決めた所の見出しの上に置く `<!-- cupola:decided -->` の行だけが必須で、見出しは何語でもかまいません。前のバージョンへの言葉をどうしたかは、Cupola が記録から出します。

## GitHub モード

`gh`（`gh auth login` 済み）を使います。ケースは Issue です。PR は二つで、プロトタイプの PR は `epic/` に向けた下書き（マージせず、合意すると閉じる）、本実装の PR はベースブランチに向けた下書きで、仕上がりに合意すると下書きから外れます。どちらもブリーフと問いを映す窓で、状態コメントを一つだけ置きます。

PR に付いた人のレビュー（コメント・Approve・Request changes・行へのコメント）は、次にコマンドを打ったときに記録に加えます（`cupola wait` の間は 20 秒ごと）。PR のふつうの会話欄は読みません。自分の PR には GitHub が Approve させないので、一人のときは `cupola review` で合意します。

## 開発

`src/beta/` は、開発用ビルドにだけ入ります（`scripts/build.mjs`）。

```sh
npm install
npm test          # node --test（Node 22.18 以上）
npm run typecheck
npm run lint
npx quintael check   # この流れ自身の約束とモデル
```

コマンドの出す文は、`src/say.ts` の `t("英語", "日本語")` で並べて書きます。

Cupola 自身のふるまいも Quintael で書いてあります（`.ael/` と `.quintael/`）。`stages` は三つの合意の行き来、`review` は一つの合意の中の往復で、作ったテストケースを `test/model.test.ts` が `src/core/flow.ts` に流します。流れを変えるときは、先に `.ael/` とモデルを直し、`pin` と `generate` をしてから実装します。ブランチやファイルが絡む所は `test/promises.test.ts` に本物のコマンドで足します。

## License

[Apache-2.0](LICENSE)

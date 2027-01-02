# Cupola 0.5

人のアバウトな要求を、今あるシステムの決まりに安定して組み込むための監視塔。いろんな言語や種類のプロジェクトを横から見て、実装の仕方には手を出さない。

人がするのは、欲しいものを言うことと、触ること。小さな直しなら、返事は「いいね、入れて」の一回で終わる。間は AI が、スキル `cupola` に従って進める。

## 流れ

| 段 | すること | 確かめるもの |
|---|---|---|
| 1. 触る | 捨てるプロトタイプを触り、要件とシナリオを合意する | 人の言葉の引用と、合意の印 |
| 2. 組み込む | 合意したシナリオを読み、決まり（AEL）とモデル（Quint）を書き直す | 合意と違わないか、頼まれていない変更が無いか、人の前の決定とぶつからないか。決まりが破れる手順が無いか（Quintael） |
| 3. 深掘りする | 空、重なり、失敗など、触らなかった場面を詰める | |
| 4. 作り直す | プロトタイプを知らない AI が、テキストだけから作る | 決まりを使う全部の場所に、シナリオを確かめるテストがあり、流れて通ったか。別の AI が読んだか。わざと壊して落ちたか |
| 5. 仕上げる | 本物を触り、細かい所を直してマージする | 人の「いいね、入れて」 |

小さな振る舞いの変更（プロトタイプ: 作らない）は 1 を飛ばし、出来上がりを一度だけ触る。見た目だけの直し（モデル: かからない）は、2 と 3 も飛ばす。範囲は、大きいか、人の前の決定とぶつかるか、欲しいものが分からない時だけ聞く。

## 使い始める

要るもの: Node.js 26 以上、git、tar、macOS か Linux（glibc）。決まりとモデルを見る [Quintael](https://github.com/kyuki3rain/quintael) と Quint は一緒に入り、AEL は `cupola init` が入れる。

```sh
git clone -b rebuild-0.5 https://github.com/kyuki3rain/cupola.git cupola-0.5
cd cupola-0.5
npm ci               # ビルドもここで済む
npm link             # どこでも cupola と打てるようにする
cd <リポジトリ>
cupola init
```

新しくする時は、`cupola-0.5` で `git pull && npm ci` を打つ。続けて、使うリポジトリで `cupola init` をもう一度打つ（設定はそのまま残り、スキルが新しくなる。直す所があれば言う）。外す時は `npm rm -g @kyuki3rain/cupola`。

`init` が置くもの: `.cupola/config.yaml`（見るプロジェクトの一覧）、`.ael/`（決まりの置き場所）、`.quintael/`（Quint のモデルの置き場所と設定）、スキル（`.claude/skills/` の `cupola` と `quintael*`）、人の発言を記録するフック（`.claude/settings.json`）。`config.yaml` に、プロジェクトとテストのコマンド（報告を `$CUPOLA_REPORT` に書くもの）を書いてコミットし、Claude Code を開き直して「〜したい」と言えば始まる。

`npx cupola` とは打たない。npm にある同じ名前の別のパッケージが動く。

## フォルダの形

一つのリポジトリだけなら、そこを監視塔にする。いくつも見るなら、監視塔のリポジトリを別に作り、`git submodule add <url>` で直下に並べる。対象のリポジトリには、何も足さない。

```text
shop-hub/
├─ .ael/                 # 決まり
│  ├─ order/             # 注文。境界づけられたコンテキストごと
│  │  ├─ model.k           # 決まり、それを使う場所、約束
│  │  ├─ scenarios.k
│  │  ├─ decisions.k
│  │  └─ tests.k           # シナリオと、プロジェクトのテストとのつなぎ
│  ├─ mail/
│  ├─ shipping/          # 共有する決まり
│  └─ ext/               # シナリオと決定の型（init が置く）
├─ .quintael/
│  ├─ models/            # Quint のモデル。要るものだけ
│  └─ bin/               # AEL。git に入れない
├─ .cupola/
│  ├─ config.yaml
│  ├─ cases/
│  ├─ epics/
│  └─ worktrees/         # git に入れない
├─ shop-web/             # submodule
└─ mailer/               # submodule
```

監視塔のコミット一つに、モデルと、それに合う各プロジェクトの版が残る。`cupola merge` は、プロジェクトを先に入れ、入った版を監視塔に書いて、最後に監視塔を入れる。手元だけで入れた後に push する時も、プロジェクトが先（監視塔で `git push --recurse-submodules=on-demand`）。監視塔だけを取ってきたら `git submodule update --init`。Cupola を通さずにプロジェクトが進んだ時は、`git submodule update --remote <フォルダ>` をしてコミットすれば追いつく。次のエピックで一緒に進めてもよい。

プロジェクトが自分の `.ael/` を持っていても、Cupola は見ないし、触らない。

Bessemer で作ったアプリは `by: bessemer` を付けて並べる。Cupola はテストを流すだけで、変えるのは Bessemer に任せる。

`.ael/` の中は、平らに並べても、コンテキストのフォルダに分けてもよい。一つのリポジトリで前から `.ael/` を使っているなら、移すものは無い。いくつものプロジェクトに分けて置いていたなら、監視塔の `.ael/` に集め、`impl.symbol` と `impl.file` の道の頭にプロジェクトのフォルダを足し、重なった決まりとシナリオを一つにする。`cupola test --all` が足りない所を言う。

## Quintael との分担

決まり（AEL）とモデル（Quint）の管理と検証は、[Quintael](https://github.com/kyuki3rain/quintael) がする。Cupola は、それを使う開発の流れ（いつ人に聞くか、合意、テスト、マージ）を受け持つ。

- **打つのは `cupola` だけでよい。** `cupola check` が `quintael check` と `quintael pin` を、`cupola merge` と `cupola test --all` が `quintael check` を、中で動かす。通らなければ、そこで止まる。
- **使い方は Quintael のまま。** Cupola だけの書き方や設定は足していない。Cupola を外しても、同じリポジトリで `quintael check` が通り、Quintael も外せば、残るのは普通の AEL と Quint のファイル。リポジトリに Quintael が入っていれば（`node_modules`）、その版を使う。
- **決まりには、モデルか、モデルにしない訳が要る。** `Invariant` が対象で、順番や同時の操作で変わるものだけを Quint にすればよい。
- Quint を直に試す時は `cupola quintael <引数>`、AEL は `cupola ael <引数>`。後の方は、submodule の中のコードも見えるように、一時フォルダに並べて見せる（AEL は submodule の中を読まない。書いたものは残らない）。

モデルからテストケースを作る `quintael generate` は、Cupola の流れでは使わない。使いたい時の説明は [Quintael の README](https://github.com/kyuki3rain/quintael#test-cases) にある。

## ケースと PR の置き場所

`.cupola/config.yaml` で選ぶ。書かなければ、ケースは `.cupola/cases/` のファイル、PR は作らず手元でマージする。

```yaml
cases: github     # ケースは Issue。スマートフォンからも書ける
pulls: github     # cupola merge が、枝を送り、PR を作り、検査が通ってから入れる
```

Notion、Jira、GitLab などは、約束に合うコマンドを書けば、その名前を設定に書くだけで使える。約束と見本は [shared/adapters.md](shared/adapters.md)。途中で置き場所を替えたら、手元に残ったケースは `cupola status` に出るので、`cupola case move <番号>` で移す。

## コマンド

`cupola help` に全部ある。よく使うのは `status`（どこにいて、次は何か）、`check`（足りない所）、`where`（決まりや言葉がどこにあるか）、`scenarios`（今あるシナリオ）、`test`（テストを流し、つないだテストが本当に通ったかを見る）、`read`（シナリオとテストが合うかを別の AI に読ませる）、`break`（わざと壊して、テストが落ちるかを見る）。`cupola --version` は、版とビルドした時のコミットを出す。

テストが終わらない時は、上限で止める。上限は、`cupola test` が30分、`cupola break` が前に通った時の5倍（短くても1分）。変えるなら、`.cupola/config.yaml` のプロジェクトに `timeout: <秒>` と書く。

## 考え方

- **シナリオは引き継ぎの文書で、流さない。** AEL に、前提、もし、ならばの形で書く。それを読んだ AI が、そのプロジェクトのいつもの書き方でテストを書き、AEL の `verified_by` でつなぐ。Cucumber もステップの定義も要らず、テストはいつもの CI でも流れる。
- **決まりは一つ、場所はいくつでも。** 決まりは AEL の `Requirement` か `Invariant`、使う場所は `Operation`。シナリオは守る決まり（`keeps`）を指し、その決まりを使う場所の数だけテストが要る。どの場所のどのシナリオにテストが無いかは、`check` が言う。
- **対象の作りには手を出さない。** Cupola は、決まりと設計を横から検査する。モデルの間のつながりも、コードやデータではなく、AEL の約束（`Interface`）をモデルどうしで突き合わせる。約束の通りに作ってあるかは、それぞれのモデルのテストが見る。
- **AEL が見ない所を見る。** AEL は、テストがあることまで。`test` は、流れて通ったかをテストの報告（JUnit XML か `go test -json`）から読む。シナリオの通りかは、`read` と `break` で確かめる。
- **人の決定は、本人の言葉に遡れるものだけ。** フックが記録した発言に引用が無ければ `[人]` と書けない。人の決定を変える時は、新しい言葉が要る。AI の決定は、聞かずに変えて一行で知らせる。フックは、サブエージェントの報告や貼り付けた文を除いて記録する。予約した実行（`/loop` など）の文は見分けられないので、その文を引用しない。
- **引き継ぐのはテキストだけ。** 形は [shared/README.md](shared/README.md)（共通フォーマット v2）。
- **段は覚えない。** どこにいるかは、ファイルと git から毎回計算する。マージに使えるのは、今の中身を見せた後の言葉だけ。コミットするのは `merge` だけで、発言の記録や結果は `.git/cupola/` に置き、枝にも履歴にも出ない。
- **確かめる所は機械がする。** コマンドは AI を呼ばない。

## 開発

```sh
npm ci
npm test            # AEL 0.3.0 が PATH に要る
npm run typecheck
```

| ファイル | 中身 |
|---|---|
| `src/formats.ts` | 共通フォーマットを読む |
| `src/epic.ts` | エピックの段と、足りない所を計算する |
| `src/tests.ts` | テストを流し、シナリオと場所の組ごとに通ったかを見る |
| `src/contracts.ts` | モデルの間の約束を突き合わせる |
| `src/proof.ts` | 別の AI に読ませる、わざと壊す |
| `src/where.ts` | 決まりがどこにあるかを探す |
| `src/ael.ts` | AEL から決まり、場所、シナリオ、テスト、決定を読む |
| `src/quintael.ts` | Quintael を呼ぶ |
| `src/adapters.ts` | ケースと PR の置き場所の約束、コマンドを動かす部品、GitHub |
| `src/desks.ts` | 手元の置き場所と、設定から置き場所を選ぶ所 |
| `src/words.ts` | 人の発言の記録 |
| `src/tower.ts` | 監視塔とプロジェクトの置き場所 |
| `src/commands.ts`、`src/cli.ts` | コマンド |

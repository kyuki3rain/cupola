# Cupola の設計

[English](design.md)（正本）

Cupola が何であり、どんな開発手法を実装し、どう配布・導入されるかを書く。作り直しの出発点とする文書で、まだ決まっていないことは[未決事項](#未決事項)にまとめる。

## 1. Cupola とは

Cupola は、AI ネイティブなチームのための開発手法と、それを回す Claude Code のスキルを配布する。4 つの部分からなる。

| 部分 | 中身 |
|------|------|
| 手法 | Issue と PR の種類、人のゲート、リリース方針、AI が自分で判断するときの規則。**これが本体**で、スキルはその実装の 1 つ |
| スキル | 手法を回す `cupola-*` スキル。仕様の生成と実装は [cc-sdd](https://github.com/gotalab/cc-sdd)（`kiro-*` スキル）に任せる |
| CLI | `npx @kyuki3rain/cupola`。導入と更新、スキルが必要とする決まりきった操作（ステータス管理、PR の検索、設定の検証）を行う |
| 雛形 | Issue と PR のテンプレート、ガードのワークフロー、ADR の雛形、steering の雛形 |

手法とスキルは、複数リポジトリで開発している製品チームで日常的に使われているものから来ている。作り直しでは、そのチームに固有のものをすべて取り除く。

## 2. 手法

### 2.1 役割

**人はコードをレビューしない。** AI の報告（要約、想定した要件、テスト結果）を読み、違和感があれば AI と前提を合わせ直す。人が手を動かすのは、誰かが責任を負うべきゲートだけである。

- 着手時に要件を合意する（case と epic）
- PR を merge する
- *許容できない失敗*（[2.7](#27-リリース方針)）に触れる作業のリリースを承認する

それ以外はスキルが行う。

### 2.2 Issue の種類

| 種類 | 何か | 置き場所 |
|------|------|---------|
| `case` | 解く価値のある課題。**解決策を書かない。** 「解決した」と言える観測できる基準を持つ | hub |
| `epic` | 1 つ以上の case を解く方針。合格基準を持ち、壊してはいけない今の振る舞いもそこに含める | hub |
| `spec` | 実行とステータス管理の単位。親 epic のサブイシューとして登録する | 実装するリポジトリ |

- case と epic は多対多。epic の本文に対象の case を並べる
- epic から spec へは GitHub のサブイシューでつなぐ（リポジトリをまたげる）
- **epic が終わっても case は閉じない。** 課題が消えたかどうかは別の判断で、人が行う
- 実害のある課題だけを case にする

### 2.3 PR の種類

| 種類 | ブランチ | 中身 | diff の範囲 |
|------|---------|------|-----------|
| `adr` | `adr/<slug>` | 意思決定の記録 | `adr/` のみ |
| `design` | `spec/design/<feature>` | `brief.md`、`requirements.md`、`design.md`、`research.md`、`spec.json` | この 5 ファイルのみ |
| `impl` | `spec/impl/<feature>` | `tasks.md`、実装、**実装に合わせて更新した spec** | 限定しない |
| `doc` | `doc/<description>` | 開発者向けドキュメント（`docs/`、`architecture/`、steering、入口の文書） | ドキュメントのパスのみ |

`chore/<description>` と `release/<version>` は手法の外の作業のためにあり、ブランチ名以外は検査しない。

ガードのワークフローは、次の PR を落とす。ブランチ名がどれにも一致しない PR、diff の範囲の外を触る PR、feature 名が spec のディレクトリと一致しない `spec/*` ブランチ、未完了のタスクが残る `impl` PR。

PR の本文はログではなく報告として書く。

| 見出し | 中身 |
|--------|------|
| 関連 Issue | `Refs #N`。`Closes` は使わない（spec を閉じるのは `cupola-complete`） |
| 概要 | 何を・なぜ、を 2〜3 行で |
| 要確認 | 相談せずに決めたこと、確かめきれなかった点 |
| 未完了 | 意図的か否かを問わず、やっていないこと |
| 検証結果 | 何を確かめる必要があり、どう確かめ、どうだったか。要件 ID ごとに書く |

### 2.4 仕様は実装に合わせる

仕様は、システムが実際にどう動くかを書く。AI が design と違う実装をしたら、**同じ impl PR の中で**仕様を実装に合わせて直す。人は merge のゲートで「仕様がこう変わった」を見る。人の望みと違う結果がそこをすり抜けたら、そのままリリースし、直しは新しい case から始める。

コードを誰も読まない中で人のゲートを意味のあるものにするため、次のようにする。

- PR の要約は、実装した AI の自己申告からではなく、diff と spec から別の AI が書く
- 受け入れテストは要件 ID から別の AI が起こし、結果を要件 ID ごとに報告する

### 2.5 聞かずに決める

着手時に要件を合意したあとは、抜けを AI が自分で補う。**人を待つ 100% より、AI が自動で進める 80% を優先する。**

- **想定した要件**: 人が決めていないことを AI が決めたら、`requirements.md` に ID（`A1`、`A2`、…）を付けて書く。根拠、外れたときの影響、覆し方も添える。design からは `（想定 A#）` で結ぶ。人はコードの代わりにこの表を読む
- **設計原則**: YAGNI、KISS、フェイルセーフ、フールプルーフ、最小権限、DRY、最小驚き。衝突したときの優先順位も決めてある。既定値を steering に入れ、プロジェクトごとに変えてよい
- **レビュー指摘の振り分け**: (0) 既存のモデルで打ち返せる、(1) 要件と原則から導ける → 直す、(2) 要件の抜け → 失敗に気づけるか・戻せるかで、想定として足すか対応しないかを決める、(3) 重要なもの → *確認モード*のときだけ人に聞く。それ以外は既定の案で進めて報告する
- **レビューの終了条件**: 要件と原則から導ける指摘が残っていなければ終わる。レビュアーがコメントを出さなくなるまで、ではない

### 2.6 case から epic への対応付け

epic を作るとき、対象の case の「解決した」基準の 1 つ 1 つを、epic の合格基準に対応付ける。対応先の無い基準は報告する。「epic は終わったが case は解決していない」の多くは、この時点で見える。

### 2.7 リリース方針

**終わった epic はリリースする。** 失敗に気づけて、戻せる限り、速さと引き換えに多少の品質の劣化を受け入れる。

例外は、プロジェクトの運用プロファイル（[5.1](#51-運用プロファイル)）で宣言した**許容できない失敗**に触れる作業である。たとえばデータの消失、セキュリティ、公開した SDK の API やデータ形式のような公開の契約、利用者が頼っている機能を奪うこと。こうした epic は、リリースの前に人が case の「解決した」基準を確かめる。

feature フラグは既定の流れには含めない。上の例外で、リリースを止めることが許されないときの選択肢とする。

速くリリースするには、すぐ戻せること、失敗に気づけること、手間をかけずに case を立てられることが要る。`cupola init` で、それぞれをどう行うかを聞く。

## 3. 構成

どのプロジェクトにも **hub**（case、epic、ADR を置くリポジトリ）と、spec とコードを置く 1 つ以上の**実装リポジトリ**がある。

- **単一リポジトリモード**: hub が実装リポジトリを兼ねる
- **hub モード**: 別に hub リポジトリがあり、その配下に実装リポジトリを clone する（submodule ではなく通常の clone）

スキルはモードで分岐しない。「hub は自分か、他か」だけを見て、パスとリポジトリ名を設定から導く。

## 4. 設定

`.cupola/config.json` をコミットする。hub モードでは、同じファイルを全リポジトリに配る。

```json
{
  "version": 1,
  "language": "ja",
  "hub": "acme/acme-project",
  "repos": [
    { "name": "core", "repo": "acme/acme-core", "role": "API and infrastructure" },
    { "name": "web",  "repo": "acme/acme-web",  "role": "Web UI" }
  ],
  "tracker": {
    "kind": "github-projects",
    "owner": "acme",
    "project_number": 12,
    "spec_status_field": "Spec Status",
    "spec_status_values": {
      "ready": "Ready", "design": "Design", "impl": "Impl", "doc": "Doc", "done": "Done"
    }
  },
  "review": { "reviewer": "copilot", "confirm_mode": false },
  "models": { "subagent": "sonnet" },
  "guard": { "doc_extra_paths": ["mkdocs.yml"] }
}
```

| キー | 意味 |
|------|------|
| `language` | 生成する Issue、PR、spec、ドキュメントの言語。cc-sdd にも渡す |
| `hub` | hub の `owner/name`。単一リポジトリモードでは自分自身 |
| `repos` | 実装リポジトリ。`name` は hub 配下の clone 先ディレクトリで、メッセージで使う短い名前も兼ねる。`role` は spec の起票先を決めるのに使う。単一リポジトリモードでは 1 件 |
| `tracker` | Projects の board に `Spec Status` を持つなら `github-projects`、持たないなら `none`。ID は保存せず、実行時に名前から引く |
| `review.reviewer` | `copilot`（GitHub Copilot のコードレビュー）か `subagent`（Claude の subagent が diff をレビューする） |
| `review.confirm_mode` | 確認モード（[2.5](#25-聞かずに決める)）の既定値。実行ごとに上書きできる |
| `models.subagent` | subagent に渡すモデル。省略すると引き継ぐ |
| `guard.doc_extra_paths` | `doc` PR が触ってよい追加のファイル |

`cupola doctor` がこのファイルを検証する。ファイルが無ければスキルは止まり、既定値にはフォールバックしない。別の board やリポジトリに書き込む事故を防ぐためである。

## 5. steering

steering は `.kiro/steering/` に置き、**プロジェクトのもの**とする。Cupola は `init` で作り、その後は上書きしない。

| ファイル | 中身 | 出どころ |
|---------|------|---------|
| `product.md`、`tech.md`、`structure.md` | cc-sdd の標準の steering | `kiro-steering` が下書きし、人が確認する |
| `operations.md` | 運用プロファイル、許容できない失敗、リリースと戻し方 | **`init` で人から聞き取る** |
| `principles.md` | 設計原則と優先順位 | Cupola の既定値。変えてよい |

hub モードでは、プロジェクト全体の steering（`operations.md`、`principles.md`）を hub に、リポジトリ固有の steering を各リポジトリに置く。spec はプロジェクトの運用プロファイルを引き継ぎ、違う部分だけを上書きする。

スキルは steering の中身を書き写さず、参照する。

### 5.1 運用プロファイル

項目は、寿命と頻度、実行主体、入力、期待される出力と副作用、不可逆性、失敗の影響、並行性、制約、**許容できない失敗**。各項目に*確認済み*・*推定*・*未設定*の印を付ける。推定と未設定の項目は保守的に扱う。不可逆な操作では安全側、それ以外では「要件に無いものを足さない」側に倒す。

## 6. スキル

| スキル | 役割 |
|--------|------|
| `cupola-case` | 雑な説明から case を作る。解決策を取り除く |
| `cupola-epic-create` | case から epic を 1 本と、配下の spec を作る。何を束ね、何を分けるかを決める。case から epic への対応表を作る |
| `cupola-epic-update` | 作業中に見つかった抜けやデグレを、進行中の epic に足す |
| `cupola-adr` | 記録すべき判断か（人が選択肢から選び、理由を述べ、その理由に汎用性がある）を判定し、そうなら ADR の PR を出す |
| `cupola-spec-design` | cc-sdd を brief から design まで回し、design PR を出す |
| `cupola-spec-impl` | cc-sdd の tasks と実装を回し、仕様を実装に合わせ、impl PR を出す |
| `cupola-review` | 設定したレビュアーを終了条件（[2.5](#25-聞かずに決める)）まで回し、CI が green であることを確かめる |
| `cupola-doc` | 開発者向けドキュメントへの影響を判定し、あれば doc PR を出す |
| `cupola-complete` | spec を閉じ、配下が全部終わったら epic を完了させ、case を閉じることは提案にとどめる（閉じない） |
| `cupola-steering` | `operations.md` と `principles.md` を保守する |
| `cupola-e2e-test` | **各リポジトリのもの。** `init` は雛形だけを置き、名前だけを固定する |

どのスキルも merge しない。merge は人が行う。

元のスキルからの変更点は次のとおり。

- 組織名、リポジトリ名、board の名前を設定から取る
- レビュー指摘の振り分け、終了条件、確認モードを [2.5](#25-聞かずに決める) に合わせる
- 想定した要件と運用プロファイルを要件に含める
- `cupola-epic-create` が case から epic への対応表を作る
- 仕様の追いつき反映を doc PR から impl PR に移す
- PR の要約を別の AI に書かせる
- GitHub Copilot を必須にしない
- 繰り返し出てくる手順（ステータスの同期、`Refs #N` による PR の検索）を CLI に移す

## 7. パッケージと CLI

パッケージは `@kyuki3rain/cupola`、コマンドは `cupola`。TypeScript で書き、Node.js の現行 LTS を対象にする。

| コマンド | 目的 |
|---------|------|
| `cupola init` | 対話式の導入（[8](#8-init)） |
| `cupola update` | Cupola が管理するファイルを更新し、cc-sdd を当て直す |
| `cupola doctor` | 設定、認証、GitHub の設定、管理ファイルのずれを検証する |
| `cupola workspace setup` | hub モード: リポジトリを clone し、各 `.claude/settings.local.json` に `additionalDirectories` を書く |
| `cupola adr index` | ADR の索引を作り直す |
| `cupola spec status <issue> [--sync] [--set <state>]` | `Spec Status` を読む、実態に合わせ直す、設定する |
| `cupola spec prs <issue>` | spec を参照する PR を、種類ごとに分けて一覧する |

最後の 2 つはスキルから呼ぶ。正確なインタフェースは、スキルを移植しながら決める。

### 7.1 導入されるファイル

| パス | 持ち主 | 備考 |
|------|-------|------|
| `.claude/skills/cupola-*/` | Cupola | `update` で上書きする |
| `.claude/skills/kiro-*/`、`.kiro/settings/` | cc-sdd（Cupola がパッチを当てる） | `update` で当て直す |
| `.claude/skills/cupola-e2e-test/` | プロジェクト | 雛形を 1 回だけ作る |
| `.kiro/steering/` | プロジェクト | 1 回だけ作る |
| `.cupola/config.json` | プロジェクト | |
| `.cupola/manifest.json` | Cupola | 管理ファイルのハッシュ。手元での編集を検知する |
| `.github/ISSUE_TEMPLATE/`、`.github/pull_request_template.md`、`.github/workflows/cupola-guard.yml` | Cupola | |
| `adr/TEMPLATE.md`、`adr/README.md` | Cupola（雛形）、生成物（索引） | hub のみ |
| `CLAUDE.md` | プロジェクト | Cupola は印を付けた節だけを保守する |

手元で編集された管理ファイルを、`update` は上書きしない。差分を示して止まる。

### 7.2 cc-sdd との統合

cc-sdd には依存し、取り込まない。Cupola は cc-sdd の版を固定し、設定の言語で一時ディレクトリに展開してから、`kiro-*` スキルと `.kiro/settings/` をプロジェクトにコピーし、少数の宣言的なパッチを当てる。一時ディレクトリに展開するのは、cc-sdd に `CLAUDE.md` を上書きさせないためで、該当する節は Cupola が自分で合流させる。

今分かっているパッチは 1 つだけで、`kiro-impl` と `kiro-discovery` の `disable-model-invocation` を `false` にする。`cupola-*` スキルからこれらを呼べるようにするためで、上流にも提案する。

## 8. init

`cupola init` は、検出できないことだけを聞き、何を変えたかを報告する。

1. **検出**: git のリモート、既存の cc-sdd や Cupola の導入、`gh` の認証、言語
2. **構成**: 単一リポジトリモードか hub モードか。hub モードなら、実装リポジトリの一覧とそれぞれの役割
3. **tracker とレビュアー**: Projects の board を使うか、どのレビュアーを使うか
4. **導入**: cc-sdd、スキル、雛形、ガードのワークフロー、設定
5. **GitHub の設定**: ラベル（`type:case`、`type:epic`、`type:spec`）。board を使うなら `Spec Status` フィールドも作る。API で設定できないものは、手作業の手順として表示する
6. **steering**: `kiro-steering` が既存のコードから `product.md`、`tech.md`、`structure.md` を下書きする。続けて聞き取りで `operations.md` を埋める。特に、許容できない失敗と、リリースの戻し方を聞く。`principles.md` は既定値で置く
7. **空実行**: 何も作らずに、今の設定で case から epic を作れることを確かめる

## 9. 元のプロジェクトの移行

元のプロジェクトを最初の利用者にする。自前の配布スクリプトを `cupola update` と `cupola workspace setup` に、設定を上のスキーマに置き換える。そこで見つかった不足は、このリポジトリの case にする。

## 未決事項

- `cupola-release` スキルが要るか。要るなら、許容できない失敗の確認のほかに何をするか
- Projects の自動化（サブイシューを board に追加する）を API で設定できるか、手作業のままにするか
- cc-sdd の更新がパッチと衝突したとき、`cupola update` がどう扱うか
- Claude Code 以外のエージェントへの対応。cc-sdd は多くのエージェントに対応しているが、Cupola はまず Claude Code だけにする
- hub モードでガードのワークフローをどう共有するか。各リポジトリにコピーするか、再利用可能なワークフローとして参照するか

# Requirements: E2E --keep-repo / --reuse-repo フラグ実装

> 本ドキュメントは 3 要件・12 項目で構成される（Requirement 1: 4 項目、Requirement 2: 5 項目、Requirement 3: 3 項目）。

## Requirement 1: `--keep-repo` フラグ — CLIからの制御

### 1.1
WHEN `--keep-repo` が `scripts/e2e/run.sh` に渡されたとき、THE SYSTEM SHALL 環境変数 `CUPOLA_E2E_KEEP_REPO=1` を設定してカーゴテストプロセスに渡す。

### 1.2
WHEN `CUPOLA_E2E_KEEP_REPO=1` が設定されているとき、THE SYSTEM SHALL `delete_repo` スコープのプリフライトチェックをスキップする。

### 1.3
WHEN `CUPOLA_E2E_KEEP_REPO=1` が設定されているとき、THE SYSTEM SHALL テスト完了後（成功・失敗を問わず）エフェメラルリポジトリを削除しない。

### 1.4
WHEN `CUPOLA_E2E_KEEP_REPO=1` が設定されているとき、THE SYSTEM SHALL テスト完了後に保持されたリポジトリの識別子（`<owner>/<name>:<seed_sha>` 形式）を stderr に出力する。`<seed_sha>` はリポジトリ作成直後のデフォルトブランチ先頭コミット SHA であり、`--reuse-repo` へそのまま渡すことで初期状態への完全なリセットが可能となる。

## Requirement 2: `--reuse-repo` フラグ — 既存リポジトリの再利用

### 2.1
WHEN `--reuse-repo <owner>/<name>:<seed_sha>` が `scripts/e2e/run.sh` に渡されたとき、THE SYSTEM SHALL 環境変数 `CUPOLA_E2E_REUSE_REPO=<owner>/<name>:<seed_sha>` を設定してカーゴテストプロセスに渡す。この形式は `--keep-repo` が stderr に出力する値と同一であり、出力をそのままコピー&ペーストして渡すことができる。

### 2.2
WHEN `CUPOLA_E2E_REUSE_REPO` が設定されているとき、THE SYSTEM SHALL `gh repo create` を呼ばずに、指定された名前の既存リポジトリを使用する。

### 2.3
WHEN `CUPOLA_E2E_REUSE_REPO` が設定されているとき、THE SYSTEM SHALL テスト開始前にリポジトリの状態をリセットする。リセット内容は以下のとおり：
- デフォルトブランチを seed commit（`CUPOLA_E2E_REUSE_REPO` に含まれる `<seed_sha>`）に force-push し、前回テストのコミット（`cupola init` によるファイルや design/impl PR マージのコミットを含む）を巻き戻す
- デフォルトブランチ以外の全ブランチを削除する
- オープン中のすべての Issue をクローズする
- オープン中のすべての PR をクローズする（マージ済みでないものも含む）

### 2.4
WHEN `CUPOLA_E2E_REUSE_REPO` が設定されているとき、THE SYSTEM SHALL 既存リポジトリをテストのワーキングディレクトリにクローンする。

### 2.5
WHEN `CUPOLA_E2E_REUSE_REPO` が設定されているとき、THE SYSTEM SHALL テスト完了後にリポジトリを削除しない（`--keep-repo` 相当の動作）。

## Requirement 3: 後方互換性と正確性

### 3.1
WHEN `--keep-repo` も `--reuse-repo` も指定されていないとき、THE SYSTEM SHALL 現在と同一の動作をする（リポジトリを作成し、テスト後に削除する）。

### 3.2
WHEN `--reuse-repo` を使用してテストを実行したとき、THE SYSTEM SHALL E2E シナリオ S01〜S20 がすべてパスする。

### 3.3
WHEN `--reuse-repo` を使用してテストを実行したとき、THE SYSTEM SHALL リポジトリ作成なしにテストが開始されるため、体感できるレベルの実行時間短縮（シナリオあたり 30〜60 秒）が得られる。

# Tasks: E2E --keep-repo / --reuse-repo フラグ実装

## [x] Task 1: run.sh に `--keep-repo` と `--reuse-repo` フラグを追加する

`scripts/e2e/run.sh` の引数パースループを拡張し、新しいフラグを環境変数に変換する。

- `--keep-repo` を受け取ったとき `CUPOLA_E2E_KEEP_REPO=1` を export する
- `--reuse-repo <owner>/<name>:<seed_sha>` を受け取ったとき次の引数をリポジトリ識別子として `CUPOLA_E2E_REUSE_REPO=<owner>/<name>:<seed_sha>` を export する
- どちらも受け取っていない場合は既存の動作に影響しない

_Requirements: 1.1, 2.1, 3.1_

---

## [x] Task 2: `prereqs.rs` で `delete_repo` スコープチェックを条件化する

`require_delete_repo_scope()` に環境変数チェックを追加し、`CUPOLA_E2E_KEEP_REPO=1` のときはスコープ検証をスキップして `Ok(())` を返すようにする。

_Requirements: 1.2_

---

## [x] Task 3: `EphemeralRepo` に `keep` フィールドを追加し、Drop 動作を変更する

### 3.1 フィールド追加と keep 時の Drop 動作

`EphemeralRepo` 構造体に `keep: bool` フィールドを追加する。`Drop` 実装を変更し、`keep == true` の場合はリポジトリを削除せず、代わりに `cupola-e2e: kept repo <owner>/<name>` を stderr に出力する。

_Requirements: 1.3, 1.4_

### 3.2 `create()` で seed SHA 取得と keep フラグを反映する

`EphemeralRepo::create()` を以下のように変更する:
- `gh repo create` 実行後、GitHub API（`gh api repos/<owner>/<name>/git/refs/heads/<default_branch>`）でデフォルトブランチの HEAD SHA を取得し、`seed_sha` フィールドに格納する
- `CUPOLA_E2E_KEEP_REPO=1` が設定されている場合は `keep = true` かつ `delete_on_drop = false` で返す

_Requirements: 1.3, 1.4, 3.1_

---

## [x] Task 4: `EphemeralRepo::reset(seed_sha)` を実装する

既存リポジトリの状態をリセットするプライベートメソッドを実装する。引数 `seed_sha` はリポジトリ作成直後の seed コミット SHA。

### 4.1 デフォルトブランチの force-push

GitHub API でデフォルトブランチ名を取得し、`seed_sha` に force-push する（`gh api PATCH /repos/<owner>/<name>/git/refs/heads/<default_branch>` に `{"sha": "<seed_sha>", "force": true}` を渡す）。この step を最初に行うことで、前回テストの `cupola init` コミットや design/impl PR マージのコミットを巻き戻す。

### 4.2 非デフォルトブランチの削除

全ブランチ一覧を取得し、デフォルトブランチ以外をすべて API 経由で削除する。各 API 呼び出しは既存の `run_gh_with_retry()` を使用する。

### 4.3 Issue クローズ

オープン中の Issue 一覧を取得し、すべてクローズする。

### 4.4 PR クローズ

オープン中の PR 一覧を取得し、すべてクローズする。

_Requirements: 2.3, 3.2_

---

## [x] Task 5: `EphemeralRepo::reuse()` コンストラクタを実装する

指定された既存リポジトリを使用するコンストラクタを実装する。引数 `full` は `<owner>/<name>:<seed_sha>` 形式（`CUPOLA_E2E_REUSE_REPO` の値をそのまま渡す）。`full` を `:` でスプリットして `<owner>/<name>` と `seed_sha` を取得し、さらに `/` でスプリットして owner / name を取得する。リポジトリの存在確認後、`reset(&seed_sha)` を呼んで状態をリセットし、`delete_on_drop = false` かつ `keep = true` の `EphemeralRepo` を返す。

_Requirements: 2.2, 2.5_

---

## [x] Task 6: `TestEnv::with_ephemeral_repo()` に reuse パスを追加する

`CUPOLA_E2E_REUSE_REPO` の有無に応じて `EphemeralRepo::reuse()` と `EphemeralRepo::create()` を分岐する。クローン処理は両パス共通で引き続き動作させる。

_Requirements: 2.2, 2.4_

---

## [x] Task 7: E2E シナリオが引き続きパスすることを検証する

手動または CI で以下を確認する。

- `devbox run -- e2e --keep-repo --tag init` でリポジトリが残り、`owner/name:seed_sha` 形式の識別子が stderr に出力される
- `devbox run -- e2e --reuse-repo <owner>/<kept-name>:<seed_sha> --tag init` でテストが成功し、リポジトリは削除されない（`--keep-repo` が stderr に出力した文字列をそのまま渡せることを確認する）
- reuse 時に default branch が seed commit に戻っていること（前回の cupola init コミット等が除去されていること）を git log で確認する
- フラグなしの通常実行（`devbox run -- e2e --tag init`）で既存の動作が変わらない
- 可能であれば複数タグで `--reuse-repo` を使いシナリオ S01〜S20 を一通り通す

_Requirements: 3.1, 3.2, 3.3_

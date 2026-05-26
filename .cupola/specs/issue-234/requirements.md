# 要件定義

## Requirement 1: cliff.toml の追加

Conventional Commits に基づき release notes をレンダリングするための設定ファイルを提供する。

### 受け入れ基準

- 1.1: WHEN リポジトリルートに `cliff.toml` が存在する THEN `git cliff --unreleased --tag v0.1.0` が空でない release notes をレンダリングできる
- 1.2: WHEN `git cliff` が実行される THEN `feat`、`fix`、`perf`、`refactor`、`docs`、`test`、`ci`、`chore` の各 Conventional Commits タイプが対応するセクションに分類される
- 1.3: WHEN `style:` タイプのコミットが存在する THEN release notes には表示されない（スキップされる）
- 1.4: WHEN Breaking changes コミット（`feat!:` または `BREAKING CHANGE:` footer）が存在する THEN `Breaking changes` セクションに分類される
- 1.5: WHEN GitHub Release ページの header に tag と date が既に表示される THEN `cliff.toml` のテンプレートは header/title を出力しない

## Requirement 2: release.yml ワークフローの追加

semver tag push を検知し、GitHub Release を自動公開する CI ワークフローを提供する。

### 受け入れ基準

- 2.1: WHEN `v*.*.*` パターンの tag が push される THEN `.github/workflows/release.yml` が発火する
- 2.2: WHEN `push: branches` や `pull_request` イベントが発生する THEN `release.yml` は発火しない
- 2.3: WHEN ワークフローが実行される THEN `actions/checkout@v4` の `fetch-depth: 0` オプションで全 git 履歴を取得する（git-cliff が全コミット履歴を必要とするため）
- 2.4: WHEN ワークフローが実行される THEN `dtolnay/rust-toolchain@stable` で stable Rust ツールチェーンをセットアップする
- 2.5: WHEN ワークフローが実行される THEN `Swatinem/rust-cache@v2` でビルドキャッシュを利用する
- 2.6: WHEN ワークフローが `gh release create` を呼び出す THEN `permissions: contents: write` が付与されている
- 2.7: WHEN リリースワークフローが実行される THEN `cargo build --release --locked` でリリースビルドを完了する

## Requirement 3: バージョン一致ガードレール

tag と `Cargo.toml` の `version` フィールドの一致を強制し、不正なリリースを防ぐ。

### 受け入れ基準

- 3.1: WHEN push された tag（例: `v0.1.0`）と `Cargo.toml` の `version` フィールドが一致する THEN ワークフローは処理を続行する
- 3.2: WHEN push された tag と `Cargo.toml` の `version` フィールドが一致しない THEN ワークフローは明確なエラーメッセージと共に `exit 1` で fail する
- 3.3: WHEN バージョン検証ステップが失敗する THEN それ以降のビルド・リリース等の不可逆なステップは実行されない（検証はビルドより前に配置する）
- 3.4: WHEN `GITHUB_REF_NAME` が semver 正規形（`vMAJOR.MINOR.PATCH` または `vMAJOR.MINOR.PATCH-prerelease`）に一致しない THEN ワークフローは即座に `exit 1` で fail する（Cargo.toml バージョン検証より前に配置し、意図しない tag による不必要なビルド・リリースを防ぐ）

## Requirement 4: GitHub Release の公開

git-cliff で生成した release notes 付きの GitHub Release を自動公開する。

### 受け入れ基準

- 4.1: WHEN tag push 後にワークフローが実行される THEN `git cliff --latest --strip header` で生成された notes を使用して `gh release create` が実行される
- 4.2: WHEN `git cliff` が空の notes を生成する THEN ワークフローは fail する（空の notes での GitHub Release 公開を防ぐ）
- 4.3: WHEN GitHub Release が作成される THEN release title は tag 名と同じになる
- 4.4: WHEN `v0.1.0` が最初のタグである THEN 以前の tag が存在しなくても release notes が生成される

## Requirement 5: プレリリース対応

プレリリース tag（例: `v0.2.0-rc.1`）を通常リリースと区別して公開する。

### 受け入れ基準

- 5.1: WHEN tag 名にハイフン（`-`）が含まれる THEN `gh release create` に `--prerelease` フラグを付与する
- 5.2: WHEN tag 名にハイフンが含まれない THEN `--prerelease` フラグは付与しない
- 5.3: WHEN `--prerelease` フラグ付きで GitHub Release が作成される THEN GitHub の "Latest release" ポインタは更新されない

## Requirement 6: v0.1.0 初回リリース tag の付与

`cliff.toml` と `release.yml` が `main` に merge されたあと、`v0.1.0` tag を `main` HEAD に retroactively 付与し初回リリースとする。

### 受け入れ基準

- 6.1: WHEN `cliff.toml` と `release.yml` が `main` に merge される THEN `v0.1.0` tag を `main` HEAD に付与して push する
- 6.2: WHEN `v0.1.0` tag が push される THEN `release.yml` が発火し GitHub Release が自動作成される

# 実装タスク

## Task 1: cliff.toml の作成

リポジトリルートに `cliff.toml` を作成し、Conventional Commits を Markdown の release notes としてレンダリングする設定を定義する。`docs/release-flow.md` §4.1 のスケルトンを基準として実装する。

### Sub-tasks

- 1.1: `[changelog]` セクションを設定する（`header = ""`、body の Jinja2 テンプレート、`trim = true`）
- 1.2: `[git]` セクションを設定する（`conventional_commits = true`、`filter_unconventional = true`、`tag_pattern`、`sort_commits = "oldest"`）
- 1.3: `commit_parsers` を定義する（feat → Features、fix → Bug fixes、perf → Performance、refactor → Refactor、docs → Documentation、test → Tests、ci → CI、chore → Chores、style → skip、BREAKING CHANGE → Breaking changes、`!` suffix → Breaking changes）
- 1.4: ローカルで `git cliff --unreleased --tag v0.1.0 --strip header` を実行し、release notes が非空でレンダリングされることを確認する

_Requirements: 1.1, 1.2, 1.3, 1.4, 1.5_

## Task 2: .github/workflows/release.yml の作成

semver tag push で GitHub Release を自動公開するワークフローを追加する。`docs/release-flow.md` §5 の骨子を基準として実装する。

### Sub-tasks

- 2.1: ワークフローのトリガーを `push: tags: ["v*.*.*"]` のみに設定する（既存の `ci.yml` は branches のみをトリガーとするため競合しない）
- 2.2: `permissions: contents: write` を設定する（`gh release create` に必要）
- 2.3: `actions/checkout@v4`（`fetch-depth: 0`）、`dtolnay/rust-toolchain@stable`、`Swatinem/rust-cache@v2` のセットアップステップを追加する
- 2.4: `GITHUB_REF_NAME` の semver 形式バリデーションステップを追加する（正規表現 `^v[0-9]+\.[0-9]+\.[0-9]+(-[a-zA-Z0-9.]+)?$` に不一致なら `exit 1`。glob `v*.*.*` は semver 非準拠 tag にもマッチするため fail-fast ガードとして最初の検証ステップに配置する）
- 2.5: `Cargo.toml` の version と tag の一致を検証するステップを追加する（`cargo metadata --no-deps --format-version 1 | jq -r '.packages[] | select(.name=="cupola") | .version'` を使用）
- 2.6: `cargo build --release --locked` ステップを追加する（バイナリは release には添付しない）
- 2.7: `kenji-miyake/setup-git-cliff@v2` で git-cliff をインストールするステップを追加する
- 2.8: `git cliff --latest --strip header` で release notes を生成し、空の場合は `exit 1` で fail するロジックを追加する
- 2.9: tag 名に `-` が含まれる場合に `--prerelease` フラグを付与する分岐ロジックを追加し、`gh release create` を実行する

_Requirements: 2.1, 2.2, 2.3, 2.4, 2.5, 2.6, 2.7, 3.1, 3.2, 3.3, 3.4, 4.1, 4.2, 4.3, 5.1, 5.2, 5.3_

## Task 3: v0.1.0 初回リリース tag の付与

`cliff.toml` と `release.yml` が `main` に merge されたあと、`v0.1.0` tag を `main` HEAD に retroactively 付与し、`release.yml` を初めて発火させて GitHub Release を作成する。

### Sub-tasks

- 3.1: merge 後に `git cliff --unreleased --tag v0.1.0 --strip header` を実行して release notes をプレビューする
- 3.2: `git tag -a v0.1.0 -m "v0.1.0"` で tag を作成し、`git push origin v0.1.0` で push する
- 3.3: GitHub Actions の `release.yml` が発火し、GitHub Release が正常に作成されることを確認する

_Requirements: 4.4, 6.1, 6.2_

# 技術設計

## アーキテクチャ概要

本 issue は Rust ソースコードへの変更を含まない。追加するのは以下の 2 つの設定ファイルのみで、既存の CI 構成（`.github/workflows/ci.yml`）と並立する形で tag-driven release pipeline を構成する。

```
git tag v0.1.0 && git push origin v0.1.0
        │
        ▼
.github/workflows/release.yml  ← (本 issue で追加)
        │
        ├─ Verify: tag == Cargo.toml version
        ├─ Build: cargo build --release --locked
        ├─ Notes: git cliff --latest --strip header  ← cliff.toml (本 issue で追加)
        └─ Publish: gh release create
```

**既存 CI との分離**: `ci.yml` は `push: branches: [main]` と `pull_request` のみをトリガーとするため、tag push では発火しない。`release.yml` はその逆で、tag push のみに応答する（Requirement 2.1, 2.2）。

---

## コンポーネント 1: cliff.toml

**場所**: リポジトリルート (`cliff.toml`)

**役割**: git-cliff の動作を定義する設定ファイル。Conventional Commits を読み取り、Markdown の release notes を生成するテンプレートを提供する。

### インターフェース

- **入力**: git コミット履歴（Conventional Commits フォーマット）
- **出力**: Markdown フォーマットの release notes（標準出力）
- **外部依存**: git-cliff CLI（ワークフロー内で `kenji-miyake/setup-git-cliff@v2` 経由でインストール）

### セクション設計

`[changelog]` セクション:

| 設定項目 | 値 | 根拠 |
|---------|-----|------|
| `header` | `""` | GitHub Release ページが tag/date を表示するため不要（Requirement 1.5） |
| `body` | Jinja2 テンプレート | group_by(attribute="group") でセクションを生成 |
| `trim` | `true` | 余分な空白・改行を除去 |

`[git]` セクション:

| 設定項目 | 値 | 根拠 |
|---------|-----|------|
| `conventional_commits` | `true` | Conventional Commits 解析を有効化 |
| `filter_unconventional` | `true` | 非 CC コミットを release notes から除外 |
| `tag_pattern` | `"v[0-9]+\\.[0-9]+\\.[0-9]+(-.*)?"` | semver + prerelease suffix 対応（Requirement 5） |
| `sort_commits` | `"oldest"` | 時系列順に並べる |

commit_parsers によるグループ分け（Requirement 1.2, 1.3, 1.4）:

| パターン | グループ |
|---------|---------|
| `^feat` | Features |
| `^fix` | Bug fixes |
| `^perf` | Performance |
| `^refactor` | Refactor |
| `^docs` | Documentation |
| `^test` | Tests |
| `^ci` | CI |
| `^chore` | Chores |
| `^style` | （skip = true で除外） |
| body `.*BREAKING CHANGE` | Breaking changes |
| `^[a-z]+!:` | Breaking changes |

---

## コンポーネント 2: .github/workflows/release.yml

**場所**: `.github/workflows/release.yml`

**役割**: semver tag push を起点とする完全自動リリースパイプライン。

### トリガーとパーミッション

```
on:
  push:
    tags: ["v*.*.*"]

permissions:
  contents: write   # gh release create のみに使用。main への push なし。
```

（Requirement 2.1, 2.2, 2.6）

> **注意**: `v*.*.*` の glob は `v1.2.3.4` や `v1.2.3foo` のような semver 非準拠 tag にもマッチし得る。
> ワークフロー内の最初のステップで `GITHUB_REF_NAME` を semver 正規表現に照合し、不一致なら fail-fast する（Requirement 3.4）。

### ステップ順序設計

不可逆ステップ（ビルド・リリース公開）の前にすべての検証を配置する（Requirement 3.3）。

```
Step 1: actions/checkout@v4 (fetch-depth: 0)        ← 全履歴取得 (Req 2.3)
Step 2: dtolnay/rust-toolchain@stable                ← Rust セットアップ (Req 2.4)
Step 3: Swatinem/rust-cache@v2                       ← ビルドキャッシュ (Req 2.5)
Step 4: Validate GITHUB_REF_NAME semver format       ← fail-fast ガード (Req 3.4)
Step 5: Verify Cargo.toml version matches tag        ← ガードレール (Req 3.1-3.3)
Step 6: cargo build --release --locked               ← ビルド (Req 2.7)
Step 7: kenji-miyake/setup-git-cliff@v2              ← git-cliff インストール
Step 8: Create GitHub Release with rendered notes    ← リリース公開 (Req 4.1-4.3, 5.1-5.3)
```

### Step 4: semver 形式バリデーションインターフェース（Requirement 3.4）

- **入力**: `GITHUB_REF_NAME`（例: `v0.1.0`、`v0.2.0-rc.1`）
- **処理**: 正規表現 `^v[0-9]+\.[0-9]+\.[0-9]+(-[a-zA-Z0-9.]+)?$` に照合
- **成功**: 正規形に一致 → 処理続行
- **失敗**: 不一致 → `echo "tag ${GITHUB_REF_NAME} is not a valid semver tag" >&2 && exit 1`
- **配置**: checkout 直後・Cargo.toml 検証より前に実行（余分なビルドを回避するための fail-fast）

### Step 5: バージョン検証インターフェース（Requirement 3）

- **入力**: `GITHUB_REF_NAME`（例: `v0.1.0`）、`cargo metadata --no-deps --format-version 1` の出力
- **処理**: `${GITHUB_REF_NAME#v}` で `v` プレフィックスを除去 → `jq` で `packages[] | select(.name=="cupola") | .version` を抽出 → 文字列比較
- **成功**: tag と version が一致 → 処理続行
- **失敗**: 不一致 → `echo "..." >&2 && exit 1`
- **`select(.name=="cupola")`**: 将来 workspace 化した際も正しく動作するよう crate 名で選択

### Step 8: リリース公開インターフェース（Requirement 4, 5）

- **notes 生成**: `git cliff --latest --strip header`
  - `--latest`: 最新タグから直前タグまでのコミットを選択（初回は全履歴）（Requirement 4.4）
  - `--strip header`: cliff.toml の `header = ""` と組み合わせて GitHub Release ページの title と重複しないようにする
- **空チェック**: notes が空の場合 `exit 1`（Requirement 4.2）
- **prerelease 判定**: `[[ "${GITHUB_REF_NAME}" == *-* ]]` で `-` の有無を確認（Requirement 5.1, 5.2）
- **gh release create**:
  - `--title "${GITHUB_REF_NAME}"` — tag 名をそのまま title に（Requirement 4.3）
  - `--notes "$notes"` — git-cliff 出力を notes に使用
  - `$prerelease_flag` — 条件付き `--prerelease`（Requirement 5.1）
  - バイナリ添付なし（O.1: v0.x は `cargo install --git` で配布のため）

---

## 要件 → コンポーネント マッピング

| 要件 | cliff.toml | release.yml |
|------|-----------|-------------|
| 1.1 – 1.5 | ✅ 主要実装 | — |
| 2.1 – 2.7 | — | ✅ 主要実装 |
| 3.1 – 3.4 | — | ✅ Step 4-5 |
| 4.1 – 4.4 | ✅ (notes 生成) | ✅ Step 8 |
| 5.1 – 5.3 | — | ✅ Step 8 |
| 6.1 – 6.2 | — | ✅ (トリガー) |

---

## 設計上の境界（Out of Scope）

| 項目 | 本 issue の扱い | 根拠 |
|------|---------------|------|
| バイナリ添付 | 対象外 | O.1: v0.x は `cargo install --git` で配布 |
| Cross-compile matrix | 対象外 | §8 P4 相当、v1.0 向け |
| crates.io publish | 対象外 | Out of Scope |
| CHANGELOG.md | 対象外 | GitHub Releases を durable archive として使用 |
| `main` への write-back | 対象外 | 一切の `git push` を行わない |
| devbox 経由の CI | 対象外 | O.3: release.yml は cargo を直接呼ぶ |

# Design: クロスプラットフォームバイナリビルド (issue-285)

## 1. アーキテクチャ概要

既存の `release.yml` は単一ジョブで「チェック → リリース作成」を行っている。本変更では、これを 4 段階のジョブパイプラインに再構成する。

```
tag push (v*.*.*)
    │
    ▼
┌─────────┐
│  check  │  fmt・clippy・test・バージョン検証
└────┬────┘
     │ needs: check
     ▼
┌────────────────┐
│ create-release │  git-cliff notes → gh release create
└────────┬───────┘
         │ needs: create-release (matrix: 4 targets)
         ▼
┌──────────────────────────────────────────────┐
│            build-upload (matrix)             │
│  x86_64-linux-musl  │  aarch64-linux-musl   │
│  x86_64-apple-darwin│  aarch64-apple-darwin  │
│                                              │
│  cargo build → tar.gz → sha256 → upload     │
└──────────────────────────────────────────────┘
         │ (全ターゲット完了後)
         ▼
┌──────────────────────┐
│  aggregate-checksums │  sha256sums.txt 収集・アップロード
└──────────────────────┘
```

**要件対応**: Requirement 5（ワークフロー構造再編成）

---

## 2. ジョブ設計

### 2.1 `check` ジョブ

**対応要件**: Requirement 5.1, 5.4

- Runner: `ubuntu-latest`
- 実行内容: 現行の release.yml にある fmt・clippy・test・バージョン検証ステップをそのまま移植
- 後続ジョブの起点となる

### 2.2 `create-release` ジョブ

**対応要件**: Requirement 3.3, 5.2

- Runner: `ubuntu-latest`
- 依存: `needs: [check]`
- 実行内容: git-cliff によるリリースノート生成 → `gh release create`（バイナリなし）
- 既存の release.yml から「Build release binary」ステップを除いて移植
- プレリリース判定ロジック（`--prerelease`）を維持

### 2.3 `build-upload` ジョブ（マトリクス）

**対応要件**: Requirement 1, 2, 3, 4.1, 6

- 依存: `needs: [create-release]`
- マトリクス定義:

| `target` | `runner` | `cross` |
|---|---|---|
| `x86_64-unknown-linux-musl` | `ubuntu-latest` | `true` |
| `aarch64-unknown-linux-musl` | `ubuntu-latest` | `true` |
| `x86_64-apple-darwin` | `macos-latest` | `false` |
| `aarch64-apple-darwin` | `macos-latest` | `false` |

- Linux ターゲットは [`cross`](https://github.com/cross-rs/cross) を使用してクロスコンパイル
- macOS ターゲットは `dtolnay/rust-toolchain@stable` + `rustup target add` でネイティブコンパイル
- 成果物: `cupola-{target}.tar.gz` および `{target}.sha256`（後続集約用）

### 2.4 `aggregate-checksums` ジョブ

**対応要件**: Requirement 4.2, 4.3

- 依存: `needs: [build-upload]`
- Runner: `ubuntu-latest`
- `actions/download-artifact` で各ターゲットのチェックサムファイルを収集
- `sha256sums.txt` として結合し `gh release upload` でアップロード

---

## 3. アーティファクト命名規則

**対応要件**: Requirement 2.1, 2.2, 6.1, 6.2

```
cupola-x86_64-unknown-linux-musl.tar.gz
cupola-aarch64-unknown-linux-musl.tar.gz
cupola-x86_64-apple-darwin.tar.gz
cupola-aarch64-apple-darwin.tar.gz
sha256sums.txt
```

アーカイブ構造（cargo-binstall 互換）:
```
cupola-{target}.tar.gz
└── cupola          ← バイナリ本体のみ（フラット配置）
```

---

## 4. 権限・シークレット

- `permissions.contents: write` は既存のまま維持（`gh release create` および `gh release upload` に必要）
- `GH_TOKEN: ${{ github.token }}` を `build-upload` ジョブでも使用

---

## 5. クロスコンパイル戦略

**対応要件**: Requirement 1.1, 1.2

Linux musl ターゲットのクロスコンパイルには `cross` を採用する。

- `cargo install cross --git https://github.com/cross-rs/cross` または `taiki-e/install-action@cross`
- `cross build --release --locked --target {target}` を実行
- Docker が GitHub Actions の `ubuntu-latest` で利用可能なため動作する

macOS ターゲットは:
- `x86_64-apple-darwin`: `macos-latest` ランナー上でネイティブビルド（`rustup target add` 不要の場合が多いが明示的に追加）
- `aarch64-apple-darwin`: `macos-latest`（Apple Silicon ランナー）または `rustup target add aarch64-apple-darwin` + クロスコンパイル。GitHub Actions の `macos-latest` は現在 M1 ランナーのため、aarch64 はネイティブビルド可能。

---

## 6. Actions/Artifact を介したチェックサム集約

**対応要件**: Requirement 4

各 `build-upload` マトリクスジョブが:
1. `shasum -a 256 cupola-{target}.tar.gz > {target}.sha256` を実行
2. `actions/upload-artifact` で `{target}.sha256` をアップロード

`aggregate-checksums` ジョブが:
1. `actions/download-artifact` で全チェックサムファイルをダウンロード
2. `cat *.sha256 > sha256sums.txt` で結合
3. `gh release upload {tag} sha256sums.txt` でリリースに添付

---

## 7. 既存ワークフローとの差分サマリ

| 変更点 | 変更前 | 変更後 |
|---|---|---|
| ジョブ数 | 1 (`release`) | 4 (`check`, `create-release`, `build-upload`, `aggregate-checksums`) |
| バイナリビルド | `ubuntu-latest` 単一 (compile check のみ) | 4 ターゲット並列 |
| アーティファクト | なし | tar.gz × 4 + sha256sums.txt |
| アップロード | なし | `gh release upload` |
| リリース作成タイミング | ビルド後 | ビルド前（check 後） |

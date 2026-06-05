# Requirements: クロスプラットフォームバイナリビルド (issue-285)

## Requirement 1: クロスプラットフォームビルドマトリクス

リリースワークフローは、semver タグのプッシュ時に 4 つのターゲットプラットフォームすべてでバイナリをビルドしなければならない。

**1.1** WHEN `v*.*.*` タグがプッシュされる THEN THE SYSTEM SHALL `x86_64-unknown-linux-musl` 向けのリリースバイナリをビルドする。

**1.2** WHEN `v*.*.*` タグがプッシュされる THEN THE SYSTEM SHALL `aarch64-unknown-linux-musl` 向けのリリースバイナリをビルドする。

**1.3** WHEN `v*.*.*` タグがプッシュされる THEN THE SYSTEM SHALL `x86_64-apple-darwin` 向けのリリースバイナリをビルドする。

**1.4** WHEN `v*.*.*` タグがプッシュされる THEN THE SYSTEM SHALL `aarch64-apple-darwin` 向けのリリースバイナリをビルドする。

**1.5** WHEN いずれかのターゲットのビルドが失敗する THEN THE SYSTEM SHALL そのターゲットのビルドを失敗としてマークし、アーティファクトをアップロードしない。

---

## Requirement 2: アーティファクトのパッケージングと命名

各バイナリは、ダウンロードと展開が容易な標準的な圧縮アーカイブとして配布しなければならない。

**2.1** WHEN バイナリがビルドされる THEN THE SYSTEM SHALL `cupola-{target}.tar.gz` という命名規則でアーカイブを作成する。ここで `{target}` は Rust ターゲットトリプル（例: `x86_64-unknown-linux-musl`）とする。

**2.2** WHEN アーカイブが作成される THEN THE SYSTEM SHALL アーカイブ内にバイナリ本体（`cupola`）のみを含める。

**2.3** WHEN リリースタグが `-` を含む（プレリリース）THEN THE SYSTEM SHALL 同様のアーティファクト命名規則を使用し、`gh release create --prerelease` フラグを立てる（既存の挙動を継承）。

---

## Requirement 3: GitHub Releases へのアップロード

ビルドされたすべてのアーティファクトを、対応する GitHub Release にアップロードしなければならない。

**3.1** WHEN すべてのターゲットのビルドが完了する THEN THE SYSTEM SHALL 各プラットフォームのアーカイブを GitHub Release にアップロードする。

**3.2** WHEN アーティファクトをアップロードする THEN THE SYSTEM SHALL `gh release upload` を使用してリリースオブジェクトに添付する。

**3.3** WHEN ビルドマトリクスジョブがアップロードを試みる THEN THE SYSTEM SHALL リリース作成ジョブが先行して完了していることを依存関係 (`needs`) で保証する。

---

## Requirement 4: SHA256 チェックサムの生成と公開

各アーティファクトの整合性検証のため、SHA256 チェックサムを生成してリリースに添付しなければならない。

**4.1** WHEN 各アーカイブが作成される THEN THE SYSTEM SHALL そのアーカイブの SHA256 チェックサムを計算する。

**4.2** WHEN すべてのチェックサムが揃う THEN THE SYSTEM SHALL すべてのチェックサムを `sha256sums.txt` として集約し GitHub Release にアップロードする。

**4.3** WHEN `sha256sums.txt` を生成する THEN THE SYSTEM SHALL `{checksum}  {filename}` 形式（`shasum -a 256` 互換）で各行を記述する。

---

## Requirement 5: ワークフロー構造の再編成

既存の `release.yml` を、チェック・リリース作成・バイナリビルドを明確に分離したジョブ構成に再設計しなければならない。

**5.1** WHEN リリースワークフローが実行される THEN THE SYSTEM SHALL 既存の CI チェック（fmt・clippy・test・バージョン検証）を専用の `check` ジョブとして先行実行する。

**5.2** WHEN `check` ジョブが通過する THEN THE SYSTEM SHALL git-cliff によるリリースノート生成と `gh release create` を `create-release` ジョブとして単独で実行する。

**5.3** WHEN `create-release` ジョブが完了する THEN THE SYSTEM SHALL ビルドマトリクスジョブを並列起動してアーティファクトをアップロードする。

**5.4** WHEN `check` ジョブが失敗する THEN THE SYSTEM SHALL リリース作成およびバイナリビルドを実行しない。

---

## Requirement 6: Homebrew / cargo-binstall 将来対応のための基盤

将来の Homebrew formula および cargo-binstall 対応を見越し、アーティファクト命名・構造を標準化しなければならない。

**6.1** WHEN アーティファクトを命名する THEN THE SYSTEM SHALL cargo-binstall が認識できるターゲットトリプルを含む命名規則（`cupola-{target}.tar.gz`）に準拠する。

**6.2** WHEN アーカイブを作成する THEN THE SYSTEM SHALL cargo-binstall のデフォルト展開パターン（アーカイブのトップレベルに実行バイナリが存在する）に準拠した構造にする。

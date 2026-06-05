# Tasks: クロスプラットフォームバイナリビルド (issue-285)

## Task 1: `check` ジョブへの CI ステップ移植

既存の `release.yml` 内の fmt・clippy・test・バージョン検証ステップを、新しい `check` ジョブに分離して移植する。現行の単一 `release` ジョブからこれらのステップを抜き出し、後続ジョブが `needs: [check]` で依存できる形にする。

- 1.1 `release.yml` を `check` / `create-release` / `build-upload` / `aggregate-checksums` の 4 ジョブ構成にリファクタリングする
- 1.2 既存の fmt・clippy・test・バージョン検証ステップを `check` ジョブに配置し、それ以外のジョブから `needs: [check]` で参照する

_Requirements: 5.1, 5.4_

---

## Task 2: `create-release` ジョブの構築

git-cliff によるリリースノート生成と `gh release create` を単独ジョブとして切り出す。バイナリアーティファクトは添付せず、リリースオブジェクトのみを作成する。既存のプレリリース判定ロジック（`--prerelease`）と空ノートガードを維持する。

- 2.1 現行の「Create GitHub Release」ステップを `create-release` ジョブに移植する
- 2.2 `gh release create` からバイナリアップロードに関する記述を除去する

_Requirements: 3.3, 5.2, 2.3_

---

## Task 3: Linux ターゲット向けビルドマトリクスの実装

`x86_64-unknown-linux-musl` と `aarch64-unknown-linux-musl` 向けのビルドを `cross` を使って `ubuntu-latest` ランナー上で実行できるようにする。

- 3.1 `taiki-e/install-action@cross`（または `cargo install cross`）を使って `cross` をセットアップするステップを追加する
- 3.2 `cross build --release --locked --target {target}` でバイナリを生成するステップを追加する
- 3.3 生成されたバイナリを `cupola-{target}.tar.gz` としてパッケージングするステップを追加する（アーカイブ内はバイナリ本体のみのフラット構成）

_Requirements: 1.1, 1.2, 2.1, 2.2, 6.1, 6.2_

---

## Task 4: macOS ターゲット向けビルドマトリクスの実装

`x86_64-apple-darwin` と `aarch64-apple-darwin` 向けのビルドを `macos-latest` ランナー上でネイティブビルドできるようにする。

- 4.1 `dtolnay/rust-toolchain@stable` で各 macOS ターゲットのツールチェーンを設定し、`rustup target add {target}` で追加する
- 4.2 `cargo build --release --locked --target {target}` でバイナリを生成するステップを追加する
- 4.3 生成されたバイナリを `cupola-{target}.tar.gz` としてパッケージングするステップを追加する

_Requirements: 1.3, 1.4, 2.1, 2.2, 6.1, 6.2_

---

## Task 5: アーティファクトのアップロード

各マトリクスジョブで生成した tar.gz を GitHub Release にアップロードする。

- 5.1 各 `build-upload` ジョブに `gh release upload {tag} cupola-{target}.tar.gz` ステップを追加する
- 5.2 `GITHUB_REF_NAME` 環境変数からタグを取得してアップロード先のリリースを特定する

_Requirements: 3.1, 3.2_

---

## Task 6: SHA256 チェックサム生成と集約

各ビルドジョブでチェックサムを計算し、最終ジョブで `sha256sums.txt` として結合してリリースに添付する。

- 6.1 各 `build-upload` ジョブで `shasum -a 256 cupola-{target}.tar.gz > {target}.sha256` を実行し、`actions/upload-artifact` でアップロードする
- 6.2 `aggregate-checksums` ジョブを追加し、`actions/download-artifact` で全チェックサムファイルを収集して `sha256sums.txt` に結合する
- 6.3 `aggregate-checksums` ジョブで `gh release upload {tag} sha256sums.txt` を実行してリリースに添付する

_Requirements: 4.1, 4.2, 4.3_

---

## Task 7: ワークフロー動作確認

変更後のワークフロー全体が意図通りに動作することを確認する。

- 7.1 `act` またはドライランで `release.yml` の YAML 構文と依存関係グラフ（`needs`）を検証する
- 7.2 既存の `ci.yml` がタグプッシュに反応しない（`branches` フィルタ）ことを確認し、二重実行が発生しないことを保証する

_Requirements: 1.5, 5.3_

---

## Task 8: `docs/release-flow.md` の更新

release-flow.md の O.1（バイナリアップロードは v1.0 まで待つ）の記述を本変更で解決済みとしてアップデートし、P4 フェーズを完了済みとマークする。



# Design: E2E --keep-repo / --reuse-repo フラグ実装

## アーキテクチャ概要

本実装は既存の E2E テストハーネスを拡張する。変更は 4 つのコンポーネントに分散する。

```
scripts/e2e/run.sh          ← フラグをパースして環境変数に変換 (Req 1.1, 2.1)
       │
       │ CUPOLA_E2E_KEEP_REPO=1
       │ CUPOLA_E2E_REUSE_REPO=<name>
       ▼
tests/e2e/prereqs.rs        ← スコープチェックの条件分岐 (Req 1.2)
tests/e2e/env.rs (TestEnv)  ← 環境変数読み取り・EphemeralRepo 生成の分岐 (Req 1.3, 2.2–2.4)
tests/e2e/repo.rs           ← EphemeralRepo の keep/reuse 動作 (Req 1.3, 1.4, 2.2–2.5)
```

## コンポーネント詳細

### 1. `scripts/e2e/run.sh` の変更

#### フラグパース

```
--keep-repo                              → export CUPOLA_E2E_KEEP_REPO=1
--reuse-repo <owner>/<name>:<seed_sha>   → export CUPOLA_E2E_REUSE_REPO=<owner>/<name>:<seed_sha>
```

既存の引数ループに新しい `case` 節を追加する。`--reuse-repo` は次の引数をリポジトリ識別子（`<owner>/<name>:<seed_sha>` 形式）として消費する。`<seed_sha>` は `--keep-repo` が stderr に出力する値に含まれており、出力をそのまま `--reuse-repo` へ渡すことで初期状態への完全なリセットが可能となる。

_対応要件: 1.1, 2.1_

---

### 2. `tests/e2e/prereqs.rs` の変更

#### `require_delete_repo_scope()` 条件化

`CUPOLA_E2E_KEEP_REPO=1` が設定されている場合、`delete_repo` スコープのチェックをスキップして `Ok(())` を返す。

```
fn require_delete_repo_scope() -> E2eResult<()>:
  if std::env::var("CUPOLA_E2E_KEEP_REPO").as_deref() == Ok("1"):
    return Ok(())        // スキップ
  // 既存のスコープ確認ロジック
```

_対応要件: 1.2_

---

### 3. `tests/e2e/repo.rs` — `EphemeralRepo` の拡張

#### データ構造への `keep` / `seed_sha` フィールド追加

```rust
pub struct EphemeralRepo {
    owner: String,
    name: String,
    seed_sha: String,      // 新規: リポジトリ作成直後の default branch HEAD SHA
    delete_on_drop: bool,
    keep: bool,           // 新規: Drop 時に削除をスキップし stderr へ出力
}
```

#### `EphemeralRepo::create()` の変更

`gh repo create` 実行後、デフォルトブランチの HEAD SHA を取得して `seed_sha` に格納する。`CUPOLA_E2E_KEEP_REPO=1` が設定されている場合、返す `EphemeralRepo` の `keep = true` かつ `delete_on_drop = false` とする。

```
fn create() -> E2eResult<EphemeralRepo>:
  // 1. gh repo create ... --add-readme
  // 2. seed_sha 取得: gh api repos/<owner>/<name>/git/refs/heads/<default_branch> | .object.sha
  // 3. CUPOLA_E2E_KEEP_REPO=1 のとき keep=true, delete_on_drop=false
  //    それ以外のとき keep=false, delete_on_drop=true
  // 4. EphemeralRepo { owner, name, seed_sha, delete_on_drop, keep } を返す
```

#### `EphemeralRepo::reuse(full)` — 新規コンストラクタ

`full` は `<owner>/<name>:<seed_sha>` 形式の文字列（`CUPOLA_E2E_REUSE_REPO` の値をそのまま渡す）。

```
fn reuse(full: &str) -> E2eResult<EphemeralRepo>:
  // 1. full を ":" でスプリットして "<owner>/<name>" と seed_sha を取得
  // 2. "<owner>/<name>" を "/" でスプリットして owner / name を取得
  // 3. リポジトリの存在確認 (gh api repos/<owner>/<name>)
  // 4. reset(&seed_sha) を呼んで状態をリセット
  // 5. delete_on_drop = false, keep = true で EphemeralRepo を返す
```

#### `EphemeralRepo::reset(seed_sha)` — 新規プライベートメソッド

```
fn reset(&self, seed_sha: &str) -> E2eResult<()>:
  // 1. デフォルトブランチ名を取得 (gh api repos/<owner>/<name> の .default_branch)
  // 2. デフォルトブランチを seed_sha に force-push
  //    (gh api PATCH repos/<owner>/<name>/git/refs/heads/<default_branch>
  //     body: {"sha": "<seed_sha>", "force": true})
  // 3. 全ブランチ一覧取得 (gh api repos/<owner>/<name>/branches)
  // 4. デフォルトブランチ以外をすべて削除 (gh api DELETE repos/<owner>/<name>/git/refs/heads/<branch>)
  // 5. オープン Issue 一覧取得 → すべてクローズ (gh issue close <number> -R <full>)
  // 6. オープン PR 一覧取得 → すべてクローズ (gh pr close <number> -R <full>)
```

デフォルトブランチの force-push は step 2 で行い、step 4 のブランチ削除より先に実行する。これにより、前回テストの `cupola init` コミットや design/impl PR のマージコミットが除去され、`cupola init` が「既存ワークスペースあり」と誤判定するのを防ぐ。

各 `gh` 呼び出しは既存の `run_gh_with_retry()` を使用する。

#### `Drop` impl の変更

```
impl Drop for EphemeralRepo:
  if self.keep:
    eprintln!("cupola-e2e: kept repo {}:{}", self.full(), self.seed_sha)
    return
  if self.delete_on_drop:
    // 既存の gh repo delete ロジック
```

_対応要件: 1.3, 1.4, 2.2, 2.3, 2.5_

---

### 4. `tests/e2e/env.rs` — `TestEnv::with_ephemeral_repo()` の変更

テスト開始時に環境変数を読み取り、`EphemeralRepo` の生成方法を分岐する。

```
fn with_ephemeral_repo() -> E2eResult<Self>:
  let reuse_full = std::env::var("CUPOLA_E2E_REUSE_REPO").ok()
  
  let repo = if let Some(full) = reuse_full:
    EphemeralRepo::reuse(&full)?            // 再利用パス: full = "<owner>/<name>:<seed_sha>"
  else:
    EphemeralRepo::create()?               // 既存の作成パス
    // create() の内部で require_delete_repo_scope() を呼ぶ
    // CUPOLA_E2E_KEEP_REPO=1 のときはその中でスキップされる (Req 1.2)
  
  // 以降のクローン・git 設定は共通
```

_対応要件: 2.2, 2.4_

## データフロー

```
devbox run -- e2e --keep-repo --tag init
  └─ run.sh: export CUPOLA_E2E_KEEP_REPO=1
      └─ cargo test --test e2e_init
          └─ TestEnv::with_ephemeral_repo()
              ├─ prereqs: delete_repo チェックをスキップ
              └─ EphemeralRepo::create() → keep=true, seed_sha="abc123..."
                  └─ Drop: eprintln!("kept repo owner/cupola-e2e-xyz:abc123..."); 削除しない

devbox run -- e2e --reuse-repo owner/cupola-e2e-xyz:abc123... --tag init
  └─ run.sh: export CUPOLA_E2E_REUSE_REPO=owner/cupola-e2e-xyz:abc123...
      └─ cargo test --test e2e_init
          └─ TestEnv::with_ephemeral_repo()
              └─ EphemeralRepo::reuse("owner/cupola-e2e-xyz:abc123...")
                  ├─ reset(seed_sha="abc123..."):
                  │    ├─ default branch を seed_sha に force-push (前回コミットを巻き戻し)
                  │    ├─ cupola/* ブランチをすべて削除
                  │    └─ Issue/PR クローズ
                  └─ Drop: 削除しない
```

## 要件カバレッジマップ

| 要件 | コンポーネント |
|------|--------------|
| 1.1  | run.sh フラグパース |
| 1.2  | prereqs.rs `require_delete_repo_scope()` |
| 1.3  | EphemeralRepo Drop + keep フィールド |
| 1.4  | EphemeralRepo Drop eprintln! |
| 2.1  | run.sh フラグパース |
| 2.2  | TestEnv::with_ephemeral_repo() 分岐 + EphemeralRepo::reuse() |
| 2.3  | EphemeralRepo::reset() |
| 2.4  | TestEnv::with_ephemeral_repo() クローン処理（共通パス） |
| 2.5  | EphemeralRepo::reuse() delete_on_drop=false |
| 3.1  | 既存パスの無変更 |
| 3.2  | reset() の完全性 |
| 3.3  | reuse() によるリポジトリ作成スキップ |

# Tracker

Authoritative for: R-IT.*.

The Tracker is the abstraction over an issue tracker (GitHub, GitLab, ...). All tracker access goes through this trait.

## Trait

```rust
trait Tracker: Send + Sync {
    async fn list_open_issues(&self) -> Result<Vec<OpenIssueRecord>>;
    async fn observe_pr(&self, pr_number: u64) -> Result<Option<PrObservation>>;
    async fn check_label_actor(&self, ctx: LabelActorCtx) -> Result<TrustOutcome>;
    async fn remove_label(&self, issue_number: u64, label: &str) -> Result<()>;
    async fn close_issue(&self, issue_number: u64) -> Result<()>;
    async fn close_pr(&self, pr_number: u64) -> Result<()>;
    async fn create_or_find_pr(&self, req: CreatePrRequest) -> Result<u64>;
    async fn reply_and_resolve_thread(
        &self,
        pr_number: u64,
        thread_id: &str,
        body: &str,
        resolved: bool,
    ) -> Result<()>;
    async fn probe(&self) -> Result<ProbeReport>;
}
```

`close_pr` is required so `reset --hard` can truly restore a clean slate. It is idempotent:

- open PR -> close it
- already closed PR -> success
- already merged PR -> success

## Tracker-neutral types

```rust
struct OpenIssueRecord {
    issue_number: u64,
    title: String,
    body: String,
    labels: Vec<String>,
    weight: Option<TaskWeight>,
    has_ready_label: bool,
}

struct PrObservation {
    state: PrState,
    mergeable: Option<bool>,
    head_sha: String,
    review_threads: Vec<ReviewThread>,
    ci_status: CiStatus,
}

struct CreatePrRequest {
    head: String,
    base: String,
    title: String,
    body: String,
    strip_close_keywords: bool,
}
```

Other supporting structs remain tracker-neutral as well.

## Trust judgement

Trust is the OR of:

1. username in `trusted_reviewers`
2. association in `trusted_associations`

In v1, `trusted_associations` is a GitHub-shaped config vocabulary because GitHub is the reference backend. Other backends map their local roles into the same abstract trust decision.

Special case:

- for ready-label trust checks, closed issues short-circuit to `Untrusted`

Review-comment trust does not use that closed-issue short-circuit.

## PR idempotency

`create_or_find_pr`:

1. search for open PRs on `req.head`
2. if found, return the existing PR number
3. otherwise create and return a new PR
4. if create races and the backend returns an "already exists / duplicate" style error (for example GitHub 422), re-query the open PR on `req.head` and return that PR number instead of failing hard

Closed PRs are not reused.

For the GitHub adapter, this duplicate-create path is expected to rely on backend error-shape inspection rather than a clean typed SDK signal. In practice that means matching the GitHub 422 duplicate-PR response, potentially by inspecting the returned error-message text, and then re-querying by head branch. This branch must be covered by an integration-style adapter test.

## Re-observation throttling

Tracker adapters should avoid fully re-observing unchanged PRs every cycle. The policy is backend-owned:

- GitHub may use cache validation headers, remembered head SHA / updated-at checks, or other cheap change detectors before a full thread/CI fetch.
- Other backends may use their own equivalent primitives.

The architecture requirement is semantic, not protocol-specific: unchanged PRs should be cheap to skip, and any throttle must remain safe for eventually observing new trusted review comments, CI transitions, merges, and closures.

## Failure semantics

| Operation | Failure mode | Cycle impact |
|-----------|--------------|--------------|
| `list_open_issues` | Err | stop the cycle after Resolve |
| `observe_pr` | Err | skip that issue this cycle |
| `check_label_actor` | Err | skip that issue this cycle; do not treat as untrusted |
| `remove_label` | Err | log; later cycles retry |
| `close_issue` | Err | log; persistent action re-fires |
| `close_pr` | Err | hard-reset cleanup for that issue fails |
| `create_or_find_pr` | Err | fail-fast inside post-processing chain |
| `reply_and_resolve_thread` | Err | only that thread remains pending |

The important security rule is: trust-check failure never degrades to "untrusted". It degrades to "skip this issue this cycle".

## Backend implementations

### GitHub adapter

- REST for `list_open_issues`, label/close operations, and `close_pr`
- GraphQL for `observe_pr`, including review-thread data and comment-author association data in the same observation pass
- review threads are paginated to completion; v1 should start from the same practical page/cap constants used in `cupola-old`
- authentication via `gh auth token`

### GitLab adapter

- REST for both observation and writes
- discussions map to review threads
- pipeline status maps to `ci_status`
- fields such as `mergeable` / `head_sha` may need backend-specific derivation rather than 1:1 field mapping

## Conformance expectations

Every Tracker implementation must prove:

- `list_open_issues` filters PRs
- `create_or_find_pr` is idempotent on open head branch
- `close_pr` is idempotent for open/closed/merged PRs
- trust outcomes match policy
- best-effort calls tolerate repeats

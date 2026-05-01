# WorldSnapshot

Authoritative for: R-IT.* (input shape), R-RT.1 (consecutive_failures derivation).

`WorldSnapshot` is the per-issue input to `decide`. It contains no events; only current state.

## Shape

```rust
struct WorldSnapshot {
    issue:             IssueSnapshot,
    design_pr:         Option<PrSnapshot>,
    impl_pr:           Option<PrSnapshot>,
    processes:         ProcessesSnapshot,
    ci_fix_exhausted:  bool,
}
```

## IssueSnapshot

```rust
enum IssueSnapshot {
    Open {
        has_ready_label:     bool,
        ready_label_trusted: bool,
        weight:              Option<TaskWeight>,
    },
    Closed,
}
```

For Decide, tracker issue state reduces to:

- open vs closed
- ready label presence
- ready label trust
- weight

`ready_label_trusted` is computed only for open `Idle` issues that currently have `agent:ready`. In every other state the value is inert and treated as `false`.

## PrSnapshot

```rust
struct PrSnapshot {
    state:               PrState,      // Open | Merged | Closed
    has_review_comments: bool,         // trust-filtered
    ci_status:           CiStatus,     // Ok | Failure | Unknown
    has_conflict:        bool,
}
```

`has_review_comments` counts only unresolved review threads containing at least one trusted comment. Threads with zero trusted comments are invisible.

## ProcessesSnapshot

```rust
struct ProcessesSnapshot {
    design:     Option<ProcessSnapshot>,
    design_fix: Option<ProcessSnapshot>,
    impl_:      Option<ProcessSnapshot>,
    impl_fix:   Option<ProcessSnapshot>,
}

struct ProcessSnapshot {
    state:                ProcessRunState,
    is_stale:             bool,
    index:                u32,
    run_id:               i64,
    session_id:           Option<String>,
    parsed_output:        Option<ParsedOutput>,
    acted_on_output:      bool,
    delivered_thread_ids: Vec<String>,
    consecutive_failures: u32,
}
```

There is no `init` process snapshot. Initialization is tracked on `Issue`, not on `ProcessRun`.

## Build sequence (Collect)

```text
for each issue in DB.find_all():
  1. derive IssueSnapshot from open-issue set + trust check cache
  2. if issue is terminal and no terminal persistence remains:
       skip it
  3. observe latest Design PR reference across all generations
  4. observe latest Impl PR reference across all generations
  5. load latest ProcessRun per kind in current generation only
  6. gather newly trusted review-comment snapshot candidates
  7. emit (WorldSnapshot, NewTrustedReviewSnapshots)
```

PR observation intentionally spans all generations so soft reset can resume from existing PRs. Process retry accounting is current-generation only.

## Trusted review snapshot side channel

Collect does two things:

1. build `WorldSnapshot`
2. gather newly trusted review-comment snapshot candidates

Those candidates contain frozen comment text for comments that:

- are unresolved
- belong to a trusted review thread
- have not yet been snapshotted by `comment_id`

Collect does not write them. Persist writes them later in the same cycle.

## Observation budget

Per cycle, against the tracker:

- 1 bulk `list_open_issues` call (or a few paginated calls)
- up to `2N` `observe_pr` calls
- up to `M` `check_label_actor` calls, where `M` is the number of open `Idle` issues with `agent:ready`

If `list_open_issues` fails, the cycle stops after Resolve. If `observe_pr` fails for one PR, only that issue is skipped.

## What Collect does not do

- no DB writes
- no stdout parsing
- no `decide`
- no cleanup / push / PR creation / reply delivery

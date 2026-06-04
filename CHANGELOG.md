# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/),
and this project adheres to [Conventional Commits](https://www.conventionalcommits.org/)
and [Semantic Versioning](https://semver.org/).

## [0.1.0] - 2026-06-04

### Bug fixes

- Align config schema with R-DM.7 / R-AR.13 and surface parse path
- Harden sqlite bootstrap atomicity and WAL verification
- Address review feedback on cupola init
- Address review feedback on cupola status
- Address review feedback on T2.1
- Address PR #69 review (T4.2 hardening)
- Address PR #70 review (T4.3 hardening)
- Address PR #71 review (T4.4 doc/test nits)
- Address PR #74 review (T5.1 derive idx/run_generation, FK + decoder coverage)
- Address PR #82 Copilot review on Claude Code handle
- Address PR #90 Copilot review on T7.2 pagination correctness
- Address PR #95 Copilot review on reset CLI rendering and test coverage
- Address PR #96 Copilot review on reset --hard worktree path safety
- Address PR #97 Copilot review on ProcessAlivePort EPERM contract and ProcessMode rendering
- Address PR #104 Copilot review on find_latest_log error handling
- Address PR #105 Copilot review on doctor adapter wiring
- Address PR #106 Copilot review on polling loop ticker
- Address PR #107 Copilot review on start --foreground
- Address PR #108 Copilot review on start daemon-mode detach
- Address PR #109 Copilot review on stop pid-file safety
- Address PR #112 Copilot review on rate-limit spike scope and provenance
- Allow dead_code on claude_code_rate_limit spike artefact
- Address PR #111 Copilot review on TestResult error conversion
- Address PR #110 Copilot review on slot-lease test wording
- Address PR #134 Copilot review on cycle wiring
- Address PR #135 Copilot review on Issue widening
- Address PR #136 Copilot review on snapshot widening
- Collapse cycle's per-issue read into one bulk list_issues_for_decide
- Address Copilot review feedback on observe_pr full slice
- Make trusted-comment fixture timestamps deterministic
- Address Copilot review feedback on Claude Code runner
- Address Copilot review on RunnerPool try_wait error handling
- Address Copilot review on PR #144
- Reject intermediate symlinks when installing init assets
- Distinguish read/stat failures from write in InitError
- Address review comments on status --all renderer
- Address Copilot review on status per-issue fields
- Address Copilot review on reset --hard outcome variants
- Address Copilot review on reset --hard branch deletion
- Address Copilot review on daemon-gate doc accuracy
- Wire mark_pr_created after successful CreatePr in execute_post_processing
- Address Copilot review on check_label_actor
- Address Copilot review on remove_label
- Skip failing check runs with empty name in fetch_ci_failure_details
- Harden nested template subdirs against symlink traversal (C-INIT.1, #162)
- Derive ci_fix_exhausted from Issue.ci_fix_count vs max_ci_fix_cycles (C-02, #173)
- RunnerPool admits by priority descending (C-03, #174)
- Only emit fallback warn after cooldown is persisted (#176)
- Build doctor's GitHub tracker inside the tokio runtime
- Route reset --hard worktree removal through git.cleanup_worktree
- Pre-stale in-flight process_runs before pool drain on graceful shutdown
- Address Copilot review on PR #210
- Migrate claude_code_runner to slash-command CLI shape
- Switch worktree branch before Impl spawn (#219) (#222)
- Auto-commit dirty worktree before Push post-processing (#229)
- Push cupola/{feature}/main from initialize_workspace (#231)
- Cupola reset --hard deletes remote feature branches (#233)
- Parse fix-skill output as ThreadReplies, not PrDraft (#246)
- Pass decision.next_state as registered_state on spawn (#247)
- Skip markdown horizontal rule when extracting PR title (#250) (#255)
- *(e2e)* Replace race-prone saw_conflicting gate with daemon evidence poll in S20 (#261)
- Pass --json-schema for design/impl spawns so PR title is structured (#264) (#268)
- Pass feature_name to spec skills as $1 (closes #266) (#269)
- Fetch+merge origin before initial Impl spawn (#267) (#270)
- Parse PR draft from top-level structured_output field (closes #272) (#273)
- Treat Closed PR as absent in Collect to break re-spawn loop (#274) (#275)
- Drop resolved threads from fix input to stop duplicate replies (#277) (#278)

### Chores

- Initial project setup with Rust + devbox
- Bootstrap dev workflow and ci
- Commit cupola init config files (#248)
- Remove stray .cupola/inputs/review_threads.json
- Remove stray .cupola/inputs/review_threads.json (post-#251)
- Remove all cupola-old references (#284) (#289)

### Documentation

- Define cupola v1 architecture
- Refine mvp architecture contracts
- Tighten mvp runtime semantics
- Resolve architecture review gaps
- Fix runtime ownership and execution semantics
- Move initialization into decide and execute
- Tighten persistence and tracker contracts
- Clarify idle transitions and runner ownership
- Add build plan and task breakdown
- Refine tasks into issue-sized tdd slices
- Add issue template for tdd tasks
- Separate frozen-payload and weight contracts in T2.4 module comment
- Clarify deferred production wiring on T3.4 decide types
- Correct decide_idle action-emission scope after T4.1
- Address PR #76 Copilot review on Slot doc links
- Address PR #77 Copilot review on slot-lease comment
- Address PR #79 Copilot review on mark_failed doc comment
- Address PR #79 Copilot review on mark_failed doc
- Address PR #80 Copilot review on stale guard
- Address PR #81 Copilot review on ORPHAN_ERROR_MESSAGE drift
- Address PR #87 Copilot review on T6.5 deferred wiring
- Address PR #88 Copilot review on T6.6 row labels
- Address PR #91 Copilot review on T7.3 ordering comments
- Address PR #93 Copilot review on storage-agnostic port doc
- Address PR #94 Copilot review on snapshot module narrative
- Clarify CountingResponse scope per PR #137 Copilot review
- Clarify StubWorktree comment per Copilot review on PR #143
- Address Copilot review on stale rate-limit comments
- Address Copilot review on set_pid lifecycle comment
- Clarify acted_on_output flip for CreatePr vs fix runs (A-MD.1, #161)
- Address Copilot review on eager vs deferred persist wording
- Complete tracker.md trait surface (#178)
- Reorder tracker.md trait listing to match source order
- Clarify data-model bootstrap, weight projection, and spec layout (#179)
- Unify init/data-model runner id and document init output verbs (#180)
- Align status/doctor output examples with implementation
- Address PR review feedback on init assets verb
- Bundle gap-analysis-2026-05-16 docs polish
- Address PR #199 review feedback
- Address remaining gap-analysis-2026-05-17 items
- Add E2E test strategy and release flow
- Tighten E2E assertions and simplify release flow
- Self-review pass — reconcile strategy doc with Rust harness
- Clarify S14 SKIP conditions to match actual preflight gates

### Features

- Add module skeleton for domain, application, adapter, bootstrap
- Load and validate .cupola/cupola.toml
- Add SQLite bootstrap with idempotent schema creation
- Bootstrap daily-rotated daemon logger
- Implement cupola init for first-run bootstrap
- Implement no-daemon path for `cupola status` (T1.6)
- Define OpenIssueRecord and tracker read contract (T2.1)
- Implement GitHub list_open_issues adapter (T2.2)
- Persist new ready issues as Idle in Discover (T2.3)
- Render persisted Idle issues in status (T2.5)
- Collect IssueSnapshot per persisted issue (T3.1)
- Ready-label trust check for Idle issues (T3.2)
- Typed Decision and MetadataUpdates (T3.3)
- Idle row-by-row decide tests (T3.4)
- Paused and Closed row-by-row decide tests (T3.5)
- Emit and execute RejectUntrustedReadyIssue (T3.6)
- Emit InitializeWorkspace for trusted-ready Idle (T4.1)
- Create worktree and design/main branches (T4.2)
- Scaffold spec files inside worktree (T4.3)
- Persist worktree_path on init success (T4.4)
- Persist init_failure_count and last_init_error on init failure (T4.5)
- Persist Idle->Paused on init retry exhaustion (T4.6)
- ProcessRun schema and repository (T5.1, closes #24)
- Lock AgentRunner port surface and ship fake runner test double (T5.2)
- T5.3 slot lease admission with Drop-based capacity return (closes #26)
- T5.4 spawn pool admission path (closes #27)
- T5.5 Resolve success path (closes #28)
- T5.6 Resolve parse-failure path (closes #29)
- T5.7 stale guard (closes #30)
- T5.8 startup recovery for orphan Running rows (closes #31)
- T5.9 Claude Code adapter spawn wrapper (closes #32)
- T6.1 Push post-processing (closes #33)
- T6.2 CreatePrRequest and tracker create path (closes #34)
- T6.3 PR create race re-query on duplicate 422 (closes #35)
- T6.4 persist pr_number and acted_on_output (closes #36)
- T6.5 design-side running/waiting rows (closes #37)
- T6.6 impl-side running/waiting rows (closes #38)
- T7.1 trusted review snapshot table (closes #39)
- T7.2 observe_pr review-thread pagination (closes #40)
- T7.3 fix input materialization from frozen snapshots (closes #41)
- T7.4 ReplyAndResolveThread execution (closes #42)
- T7.5 per-thread eager persistence (closes #43)
- T7.6 ci_fix_count increment/reset semantics in decide (closes #44)
- T7.7 cupola reset soft path (closes #45)
- T7.8 cupola reset --hard close_pr precondition + artifact cleanup (closes #46)
- T7.9 cupola status PID-file branches (refs #47)
- T7.9.b cupola logs tail with daily-file follow (closes #98)
- T7.9.c cupola doctor diagnoses start + operational readiness (closes #99)
- T7.9.d polling_loop ticker drives cycles with tokio::select shutdown (closes #100)
- T7.9.e cupola start --foreground daemon lifecycle (closes #101)
- T7.9.f cupola start daemon-mode detach (closes #102)
- T7.9.g cupola stop graceful daemon termination (closes #103)
- S1 Claude Code rate-limit signal matcher (closes #48)
- S3 empty re-query error path harness for duplicate-PR race (closes #50)
- S2 slot lease forced-kill and concurrent property tests (closes #49)
- Wire CycleDeps + cycle() into the polling loop (closes #114)
- Widen Issue domain projection + add consecutive_failures derivation (closes #115)
- Extend ProcessSnapshot/ProcessesSnapshot with fix slots (closes #116)
- Add Tracker::close_issue port + GitHub adapter (closes #117)
- Add top-level decide dispatcher (closes #118)
- Full observe_pr + Collect PR observation pipe-through (closes #119)
- Add Persist module (Decision write-back + trusted review snapshots) (closes #120)
- ClaudeCodeRunner + rate-limit / non-zero-exit handling + stdout/stderr persistence (closes #121)
- RunnerPool struct + cycle Resolve wiring + graceful shutdown (closes #122)
- Wire LocalAction::InitializeWorkspace into Execute (closes #123)
- Decide_design_fixing/impl_fixing/completed + Completed-state actions (closes #124)
- Wire fix-loop spawn / reply emission and execute dispatch (closes #125)
- Install Claude Code skill assets and settings on cupola init (closes #126)
- Cupola init --upgrade flag (closes #127)
- Add --all flag to cupola status
- Status per-issue field expansion + hint suffixes (closes #129)
- Cupola reset --hard CLI entry point
- Cupola reset <issue>... multi-issue support
- Reset --hard local branch deletion
- Stale-PID detection in init/reset daemon gate
- Implement GithubTracker::check_label_actor (#155)
- Implement GithubTracker::close_pr (H3)
- Record rate-limit cooldown on pool reap (H4)
- Implement GithubTracker::remove_label (H2)
- Persist process_runs.pid after successful spawn (P-PR.1)
- Materialise ci_errors.txt for *Fix input bundles (A-AR.2, #160)
- Install bundled rules/templates under .cupola/settings (C-INIT.1, #162)
- Build ProcessesSnapshot from DB in Collect (C-01, #172)
- Render frozen issue labels in design issue.md (M-06, #175)
- Log R-AR.14 fallback cooldown imprecision (#176)
- Aggregate per-file ItemStatus into init assets verb
- Per-skill ParsedOutput parser for claude_code adapter (#213) (#215)
- *(init)* Full-bootstrap init + content-aware doctor hints (#242)
- Fetch origin/main before worktree creation (#256)
- Fetch+merge origin before ImplFix spawn (closes #254) (#257)
- Add --keep-repo and --reuse-repo flags to E2E test harness (#276)
- Add real headless 429 capture fixture and classify it (closes #113) (#279)

### Performance

- Hashset-back pending reply scans in Decide
- Add dedicated index for latest_per_kind_in_generation (#172)

### Refactor

- Consolidate unused_imports allow into file-level attribute
- Clarify LoggerGuard semantics and propagate read_dir errors
- Open status DB read-only and pin active-issue rendering
- Address Copilot review on T3.1 collect
- Address Copilot review on T3.2 trust check
- Mark placeholder action enums non_exhaustive (T3.3)
- Address PR #75 review on AgentRunner port
- Keep build_runners pub(crate), inline propagation test (#174)
- Remove dead IssueRepository::update_state surface (I-04, #177)
- Drop unused extra_env_allowlist field, document HOME-based auth
- Introduce TrackerCapability enum for doctor-only methods

### Tests

- Lock write-once frozen issue payload contract (T2.4)
- Cover best-effort tracker-action contract and use exhaustive match
- Improve error message for duplicate-422 empty re-query test
- Pin retry-on-5xx via count >= 2 in close_issue adapter
- Address Copilot review on close_pr body matcher coverage
- Add E2E harness and first init scenarios
- Tighten e2e init scenarios to match strategy doc spec
- *(e2e)* Cover S02–S18 catalogue, harness extensions, Copilot fixes
- Address Copilot review comments on PR #209
- Add fake_claude_success.sh shim (#212 infra half) (#214)
- Unskip S06/S07/S11/S14/S15 E2E scenarios via fake-claude shim (#216)
- Preserve E2E tempdir on failure for post-mortem debugging (#223)
- Retry gh CLI on 5xx with exponential backoff (#224)
- Fix S05 Keychain binding and S15 status whitespace assertion (#227)
- *(e2e)* Implement S19 and S20 polling scenarios (#260)

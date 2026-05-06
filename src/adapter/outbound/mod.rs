pub mod claude_code;
// Spike artefact (issue #48): not yet wired into the production adapter.
// Kept crate-private so future refinements are not semver-breaking on the
// public API surface. The fixture-driven harness lives inline as the
// module's `fixture_round_trip` test sub-module.
pub(crate) mod claude_code_rate_limit;
pub mod git_worktree;
pub mod github;
#[cfg(unix)]
pub mod process_alive;
#[cfg(unix)]
pub mod signal_sender;
pub mod sqlite;

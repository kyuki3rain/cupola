pub mod child_process_registry;
pub mod claude_code;
// Issue #121 wires `detect_rate_limit` into the production adapter
// (`claude_code::ClaudeCodeHandle::wait`); the matcher itself stays
// crate-private because the only legitimate caller is the runner-side
// adapter and a public re-export would let an unrelated module reach
// past the handle's structured surface.
pub(crate) mod claude_code_rate_limit;
pub mod claude_code_runner;
pub mod git_worktree;
pub mod github;
#[cfg(unix)]
pub mod process_alive;
#[cfg(unix)]
pub mod signal_sender;
pub mod sqlite;

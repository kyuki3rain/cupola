//! Input port consumed by `cupola init` Phase 2 to fill required
//! `cupola.toml` fields interactively.
//!
//! Authoritative for: the Phase 2 ("Configure `cupola.toml`") prompt
//! interaction documented in `docs/commands/init.md`. The use case
//! itself (`crate::application::init::configure`) is responsible for
//! deciding *which* fields to prompt; the port owns only the
//! "ask the operator one question and read one line back" boundary so
//! tests can drive the flow against a scripted `Vec<String>` answer
//! list without an actual terminal.
//!
//! The trait is intentionally narrow — one `prompt` call per
//! field, full stop. TTY detection lives in the CLI handler (which
//! calls `std::io::IsTerminal` on stdin before invoking Phase 2)
//! rather than on this port, because the use case never needs to
//! ask "are we interactive?" — it's either driven through this
//! port or not driven at all. Multi-field forms, validation
//! retries, and richer UI (colors / cursor control) all live in
//! the adapter if we ever want them; keeping them out of the port
//! lets every test impl stay a `Vec<String>` and a counter.
//!
//! See `docs/commands/init.md`'s "Phase 2 — Configure cupola.toml" for
//! the per-field prompt text and default-value sources.
//!
//! ## Why is this an input port?
//!
//! `cupola init` reads from stdin and writes to stdout — both are
//! *inbound* edges of the system in the inbound/outbound split used
//! elsewhere in this codebase. The trait lives under
//! `application/port/` because the use case calls it, but a concrete
//! impl lives next to the CLI handler in `adapter/inbound/`, mirroring
//! how `ProcessAlivePort` is consumed by the same use case from the
//! application layer with a Unix-only adapter in `adapter/outbound/`.

use thiserror::Error;

/// Operator-input contract for `cupola init` Phase 2 prompts.
pub trait InitPrompt {
    /// Display a single prompt and return the operator's response.
    ///
    /// `field` is a human-readable label (e.g. `"GitHub owner"`),
    /// `default` is the suggested value rendered in `[brackets]` after
    /// the prompt. An empty response (the operator pressed Enter)
    /// means "accept the default": the adapter MUST return
    /// `default.to_string()` in that case so the use case never sees
    /// an empty string at this layer.
    ///
    /// Returning `Err` is the cancel path: EOF on stdin (operator
    /// hit Ctrl-D) or any I/O failure reading the prompt. Ctrl-C
    /// is NOT surfaced here — it terminates the process via the
    /// default SIGINT handler before this method gets a chance to
    /// return. Phase 2 takes that as "init aborts entirely",
    /// matching what happens to every other in-flight syscall in
    /// the process.
    fn prompt(&mut self, field: &str, default: &str) -> Result<String, InitPromptError>;
}

/// Reason a prompt could not be completed. Surfaced to the CLI so an
/// operator who hit Ctrl-D mid-prompt sees a clean "aborted" message
/// rather than a panicked stack trace. Ctrl-C does not flow through
/// this enum — it goes straight to SIGINT and terminates the process.
#[derive(Debug, Error)]
pub enum InitPromptError {
    /// Operator hit EOF (Ctrl-D) before answering.
    #[error("init prompt cancelled (EOF on stdin)")]
    Eof,
    /// Underlying I/O error reading from stdin or writing the prompt.
    #[error("init prompt I/O error: {0}")]
    Io(#[from] std::io::Error),
}

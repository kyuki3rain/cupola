//! Domain types for agent-runner session continuation.
//!
//! `SessionMode` and `SessionId` are part of the `SpawnAction::Process`
//! payload (see `docs/architecture/decision.md`) and the `AgentRequest`
//! shape (see `docs/architecture/agent-runner.md`). Both consumers live
//! in different layers — `Decision` in domain, `AgentRequest` in
//! application — so the type itself belongs in the domain so neither
//! layer has to depend on the other.
//!
//! MVP automatic spawns always use `New`. `Continue(SessionId)` remains
//! in the contract so future business logic can request resume from a
//! persisted `process_runs.session_id` without reshaping `Decision` or
//! `AgentRequest`.

/// Authoritative session identifier observed from the runner's runtime
/// output / exit handling. Persisted in `process_runs.session_id` so
/// later business logic can request `SessionMode::Continue(id)` without
/// the runner having to search by issue / spec.
pub type SessionId = String;

/// Whether to start a fresh agent session or resume a persisted one.
///
/// MVP autospawns always pass `New`; `Continue` is part of the contract
/// so future business logic (operator resume, recovery flows) can
/// activate session continuation without a port change.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SessionMode {
    New,
    Continue(SessionId),
}

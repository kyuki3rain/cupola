//! Workflow state for a persisted issue.
//!
//! Authoritative for: the `State` variants in
//! `docs/architecture/state-machine.md`. Each variant maps 1:1 to a row in
//! that document's transition table; renaming, merging, or splitting a
//! variant is a state-machine change, not a refactor.
//!
//! `State` is intentionally `Copy` and `Hash`: the polling loop carries it on
//! the stack across Decide rows and uses it as a hash-map key when grouping
//! per-state metrics, so making the type cheap to clone keeps callers from
//! reaching for a borrow that would re-introduce lifetimes through the
//! `Decision` chain. Serde derives let SQLite repositories store the textual
//! variant tag (matching `as_str`) without a hand-written conversion layer.

use serde::{Deserialize, Serialize};

/// Persisted workflow state for one issue.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum State {
    Idle,
    DesignRunning,
    DesignReviewWaiting,
    DesignFixing,
    ImplementationRunning,
    ImplementationReviewWaiting,
    ImplementationFixing,
    Completed,
    Paused,
    Closed,
}

impl State {
    /// Canonical persisted form. Matches the JSON variant tags so SQLite
    /// text columns and serialized snapshots agree on the same vocabulary.
    pub const fn as_str(&self) -> &'static str {
        match self {
            Self::Idle => "Idle",
            Self::DesignRunning => "DesignRunning",
            Self::DesignReviewWaiting => "DesignReviewWaiting",
            Self::DesignFixing => "DesignFixing",
            Self::ImplementationRunning => "ImplementationRunning",
            Self::ImplementationReviewWaiting => "ImplementationReviewWaiting",
            Self::ImplementationFixing => "ImplementationFixing",
            Self::Completed => "Completed",
            Self::Paused => "Paused",
            Self::Closed => "Closed",
        }
    }

    /// Parse the canonical persisted form back into a typed [`State`].
    ///
    /// SQLite stores the textual variant tag from [`Self::as_str`]; read
    /// paths that need the typed enum (e.g. the `cupola reset` use case
    /// inspecting the current state for its precondition error message)
    /// route the column through this helper so the round-trip is
    /// implemented in exactly one place. Returning `None` for unknown
    /// strings keeps the caller in control of error wording without
    /// pulling in `FromStr`'s fixed `()` error type.
    pub fn from_persisted(s: &str) -> Option<Self> {
        let parsed = match s {
            "Idle" => Self::Idle,
            "DesignRunning" => Self::DesignRunning,
            "DesignReviewWaiting" => Self::DesignReviewWaiting,
            "DesignFixing" => Self::DesignFixing,
            "ImplementationRunning" => Self::ImplementationRunning,
            "ImplementationReviewWaiting" => Self::ImplementationReviewWaiting,
            "ImplementationFixing" => Self::ImplementationFixing,
            "Completed" => Self::Completed,
            "Paused" => Self::Paused,
            "Closed" => Self::Closed,
            _ => return None,
        };
        Some(parsed)
    }
}

impl std::fmt::Display for State {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    type TestResult = Result<(), Box<dyn std::error::Error>>;

    #[test]
    fn state_serializes_as_pascal_case_variants() -> TestResult {
        assert_eq!(serde_json::to_string(&State::Idle)?, "\"Idle\"");
        assert_eq!(
            serde_json::to_string(&State::DesignRunning)?,
            "\"DesignRunning\""
        );
        assert_eq!(serde_json::to_string(&State::Paused)?, "\"Paused\"");
        Ok(())
    }

    #[test]
    fn state_as_str_matches_serialized_form() -> TestResult {
        for state in [
            State::Idle,
            State::DesignRunning,
            State::DesignReviewWaiting,
            State::DesignFixing,
            State::ImplementationRunning,
            State::ImplementationReviewWaiting,
            State::ImplementationFixing,
            State::Completed,
            State::Paused,
            State::Closed,
        ] {
            let serialized = serde_json::to_string(&state)?;
            let expected = format!("\"{}\"", state.as_str());
            assert_eq!(serialized, expected, "state={state:?}");
        }
        Ok(())
    }

    #[test]
    fn state_from_persisted_round_trips_every_variant() {
        for state in [
            State::Idle,
            State::DesignRunning,
            State::DesignReviewWaiting,
            State::DesignFixing,
            State::ImplementationRunning,
            State::ImplementationReviewWaiting,
            State::ImplementationFixing,
            State::Completed,
            State::Paused,
            State::Closed,
        ] {
            assert_eq!(
                State::from_persisted(state.as_str()),
                Some(state),
                "round-trip failed for {state:?}",
            );
        }
    }

    #[test]
    fn state_from_persisted_rejects_unknown_strings() {
        assert_eq!(State::from_persisted(""), None);
        assert_eq!(State::from_persisted("Cancelled"), None);
        assert_eq!(State::from_persisted("idle"), None);
    }
}

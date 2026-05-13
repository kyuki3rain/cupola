//! Integration test for issue #160 (A-AR.2) — the byte-for-byte
//! cupola-old `ci_errors.txt` format that
//! [`materialize_ci_errors_txt`] produces.
//!
//! Per `docs/architecture/agent-runner.md`'s per-skill input contract,
//! `ci_errors.txt` is one of the two files the `*Fix` skill may
//! consume from `{worktree}/.cupola/inputs/`. The skill prompt (and
//! operators reading the file by hand during triage) expect the
//! cupola-old markdown layout, so a regression that whitespace-mangled
//! the framing would surface here rather than as a noisy agent
//! prompt the next time a CI-failure fix actually fires.
//!
//! The unit tests inside the module (`src/application/ci_errors_input.rs`)
//! pin the empty-input shape and the truncation suffix. This file
//! pins the full happy-path frame so a future refactor of the writer
//! cannot drift away from the cupola-old contract without an explicit
//! test update.

use anyhow::{Result, anyhow};

use cupola::application::ci_errors_input::{
    CiErrorEntry, OUTPUT_TEXT_BUDGET, TRUNCATION_SUFFIX, materialize_ci_errors_txt,
};

type TestResult = Result<()>;

/// Byte-for-byte cupola-old layout for a two-entry payload that
/// exercises every conditional section: entry 0 has both
/// `output_summary` and `output_text`, entry 1 has only the conclusion.
/// The expected string below is the literal cupola-old output, so a
/// regression that dropped a blank line or reordered the Summary /
/// Details headers would surface as a `!=` on the rendered bytes.
#[test]
fn materialize_ci_errors_txt_matches_cupola_old_format_byte_for_byte() -> TestResult {
    let entries = vec![
        CiErrorEntry {
            check_run_name: "ci/lint".to_string(),
            conclusion: "failure".to_string(),
            output_summary: Some("clippy reported 2 errors".to_string()),
            output_text: Some("error: unused variable `x`\nerror: unreachable code".to_string()),
        },
        CiErrorEntry {
            check_run_name: "ci/test".to_string(),
            conclusion: "timed_out".to_string(),
            output_summary: None,
            output_text: None,
        },
    ];

    let bytes = materialize_ci_errors_txt(&entries);
    let actual = String::from_utf8(bytes)?;

    let expected = "\
# CI Failure Report

## ci/lint
Conclusion: failure

### Summary
clippy reported 2 errors

### Details
error: unused variable `x`
error: unreachable code

---

## ci/test
Conclusion: timed_out

---
";

    assert_eq!(
        actual, expected,
        "rendered ci_errors.txt must match the cupola-old layout byte-for-byte; \
         drift here would change the prompt the *Fix skill consumes",
    );
    Ok(())
}

/// An entry with only the summary section emits the Summary header
/// but not the Details header. This pins the conditional emission of
/// the per-section headers — a regression that always wrote Details
/// (even when `output_text` is `None`) would surface as a stray
/// `### Details\n\n` block here.
#[test]
fn materialize_ci_errors_txt_summary_only_skips_details() -> TestResult {
    let entries = vec![CiErrorEntry {
        check_run_name: "ci/lint".to_string(),
        conclusion: "failure".to_string(),
        output_summary: Some("summary text".to_string()),
        output_text: None,
    }];

    let bytes = materialize_ci_errors_txt(&entries);
    let actual = String::from_utf8(bytes)?;

    let expected = "\
# CI Failure Report

## ci/lint
Conclusion: failure

### Summary
summary text

---
";
    assert_eq!(actual, expected);
    Ok(())
}

/// `output_text` over [`OUTPUT_TEXT_BUDGET`] bytes is truncated, with
/// [`TRUNCATION_SUFFIX`] appended. The unit test inside the module
/// pins the surviving byte count exactly; this integration test
/// double-checks the suffix lands inside the `### Details` section
/// (not at the file end, which would be a refactor signal that
/// truncation drifted outside the entry frame).
#[test]
fn materialize_ci_errors_txt_truncates_oversized_output_text() -> TestResult {
    let long = "z".repeat(OUTPUT_TEXT_BUDGET + 1024);
    let entries = vec![CiErrorEntry {
        check_run_name: "ci/build".to_string(),
        conclusion: "failure".to_string(),
        output_summary: None,
        output_text: Some(long),
    }];

    let bytes = materialize_ci_errors_txt(&entries);
    let actual = String::from_utf8(bytes)?;

    let suffix_pos = actual.find(TRUNCATION_SUFFIX).ok_or_else(|| {
        anyhow!(
            "oversized output_text must surface TRUNCATION_SUFFIX so the agent does not treat \
             the cut log tail as the authoritative end of the failing job's output",
        )
    })?;
    let entry_sep_pos = actual.find("\n---\n").ok_or_else(|| {
        anyhow!(
            "each entry must terminate with `\\n---\\n`; the truncation suffix must land before \
             this separator so it stays inside the entry's `### Details` section",
        )
    })?;
    assert!(
        suffix_pos < entry_sep_pos,
        "TRUNCATION_SUFFIX must appear inside the entry's body, not after the entry separator",
    );
    Ok(())
}

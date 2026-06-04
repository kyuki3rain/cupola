//! Frozen-input materialization for the `*Fix` skill's `ci_errors.txt`.
//!
//! Authoritative for: A-AR.2 (gap analysis 2026-05-12) — the second half
//! of the per-skill input contract in `docs/architecture/agent-runner.md`:
//!
//! > `design-fix` / `impl-fix`: `review_threads.json` and/or
//! > `ci_errors.txt`. At least one must exist.
//!
//! [`fix_input::materialize_review_threads_json`][rt] owns the
//! review-threads half of that contract; this module owns the CI half.
//!
//! Like the review-threads half, this is the **pure** transformation
//! step. The tracker port produces a `Vec<CiErrorEntry>` (live data —
//! GitHub check-run summaries are not frozen in the DB) and this
//! function renders the byte payload the agent consumes from
//! `{worktree}/.cupola/inputs/ci_errors.txt`. Filesystem assembly into
//! an [`InputBundle`][bundle] happens one layer up in
//! `application::cycle::build_inputs_for_spawn`.
//!
//! ## Format
//!
//! Ported verbatim from the legacy `write_ci_errors_input`
//! (legacy `src/application/io.rs:135-173`):
//!
//! ```text
//! # CI Failure Report
//!
//! ## <check_run_name>
//! Conclusion: <conclusion>
//!
//! ### Summary
//! <output_summary>
//!
//! ### Details
//! <output_text>
//!
//! ---
//! ```
//!
//! Section headers are emitted only when the corresponding field is
//! `Some`. Empty entry list materialises as the bare `# CI Failure Report\n`
//! header so callers that always write the file see a stable shape.
//!
//! ## Why a fetch-time pure function and not a write-time DB read
//!
//! The legacy implementation half-implemented this surface: the writer and shape were
//! there, but the GraphQL fetcher hard-coded `output_summary: None`,
//! `output_text: None` and the writer was never wired into the spawn
//! path. v1 closes that gap by:
//!
//! 1. fetching the full check-run output from the tracker at fix-spawn
//!    time (`Tracker::fetch_ci_failure_details`), and
//! 2. handing the result straight into this pure function.
//!
//! No DB row is involved: unlike trusted review comments — which must
//! be frozen at first sight to defeat post-trust edits — CI log text is
//! produced by a job system the agent cannot edit. The agent only
//! needs the failing job's output as it currently stands; persisting
//! it would just add staleness without buying any trust property.
//!
//! ## Output-text truncation
//!
//! `output_text` is the failing job's full log tail and on a noisy
//! workflow can grow to hundreds of kilobytes. To keep the agent
//! prompt bounded the writer caps each entry's `output_text` at
//! [`OUTPUT_TEXT_BUDGET`] and appends [`TRUNCATION_SUFFIX`] when it
//! trims. `output_summary` is GitHub's short markdown summary and is
//! emitted untruncated — the per-entry budget assumes the summary is
//! already short by construction, so truncating it would lose the
//! highest-signal lines for no payload-size win.
//!
//! [rt]: crate::application::fix_input::materialize_review_threads_json
//! [bundle]: crate::application::port::agent_runner::InputBundle

/// One failing check run, as the tracker port hands it to the writer.
///
/// Field shapes mirror the legacy `CiErrorEntry` so the writer below
/// can stay a byte-for-byte port. `output_summary` and `output_text`
/// are both `Option` because GitHub's check-run output object is
/// itself optional and either field can be absent on a real run.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CiErrorEntry {
    pub check_run_name: String,
    pub conclusion: String,
    pub output_summary: Option<String>,
    pub output_text: Option<String>,
}

/// Per-entry cap on `output_text` bytes. ~50KB matches the legacy implementation's
/// practical observation budget; the suffix below tells the agent the
/// text is incomplete so it does not treat a clipped log tail as the
/// authoritative end of the failing job's output.
pub const OUTPUT_TEXT_BUDGET: usize = 50 * 1024;

/// Suffix appended after a truncated `output_text`. The leading newline
/// guarantees the marker lands on its own line in the rendered
/// markdown so an agent reading the file by line cannot conflate it
/// with the preceding log content.
pub const TRUNCATION_SUFFIX: &str = "\n…(truncated)";

/// Render `ci_errors.txt` from a slice of failing check-run entries.
///
/// Pure function: no I/O, no clock, no DB. The byte payload is what
/// `application::cycle::build_inputs_for_spawn` puts into the
/// [`InputBundle`][bundle] under `ci_errors.txt`.
///
/// ## Empty input
///
/// Returns the bare `# CI Failure Report\n` header. Per
/// `docs/architecture/agent-runner.md` the file may be omitted
/// entirely when there's nothing to surface (the per-skill contract
/// only requires that *one* of `review_threads.json` / `ci_errors.txt`
/// exists), but this function is the wire-format boundary, not the
/// I/O boundary — emitting just the header keeps the byte shape
/// stable for callers that always write the file.
///
/// ## Truncation
///
/// `output_text` longer than [`OUTPUT_TEXT_BUDGET`] is cut on a UTF-8
/// char boundary and followed by [`TRUNCATION_SUFFIX`]. `output_summary`
/// is emitted untruncated — see the module-level comment for why.
///
/// [bundle]: crate::application::port::agent_runner::InputBundle
pub fn materialize_ci_errors_txt(errors: &[CiErrorEntry]) -> Vec<u8> {
    let mut content = String::from("# CI Failure Report\n");

    for entry in errors {
        content.push_str("\n## ");
        content.push_str(&entry.check_run_name);
        content.push('\n');
        content.push_str("Conclusion: ");
        content.push_str(&entry.conclusion);
        content.push('\n');

        if let Some(ref summary) = entry.output_summary {
            content.push_str("\n### Summary\n");
            content.push_str(summary);
            content.push('\n');
        }

        if let Some(ref text) = entry.output_text {
            content.push_str("\n### Details\n");
            content.push_str(&truncate_output_text(text));
            content.push('\n');
        }

        content.push_str("\n---\n");
    }

    content.into_bytes()
}

/// Truncate `text` to at most [`OUTPUT_TEXT_BUDGET`] bytes on a UTF-8
/// char boundary and append [`TRUNCATION_SUFFIX`]. Returned string is a
/// fresh allocation; below the budget the function returns the input
/// verbatim (also as a fresh allocation, for shape symmetry with the
/// truncated branch). The char-boundary scan is bounded by at most 3
/// bytes — UTF-8 code points are at most 4 bytes — so this stays O(1)
/// per entry regardless of input length.
fn truncate_output_text(text: &str) -> String {
    if text.len() <= OUTPUT_TEXT_BUDGET {
        return text.to_string();
    }
    let mut cut = OUTPUT_TEXT_BUDGET;
    while cut > 0 && !text.is_char_boundary(cut) {
        cut -= 1;
    }
    let mut out = String::with_capacity(cut + TRUNCATION_SUFFIX.len());
    out.push_str(&text[..cut]);
    out.push_str(TRUNCATION_SUFFIX);
    out
}

#[cfg(test)]
mod tests {
    //! Narrow unit checks the integration test (`tests/ci_errors_input_format.rs`)
    //! cannot easily reach: the empty-input header shape, the truncation
    //! suffix attachment, and the char-boundary safety of the truncation
    //! cut. The integration test pins the byte-for-byte legacy
    //! format on the full happy-path.
    //!
    //! The tests return `anyhow::Result<()>` so the repo-wide
    //! `unwrap_used = "deny"` / `expect_used = "deny"` lints stay
    //! happy without sprinkling `.expect(...)` over fixture setup —
    //! mirroring the convention in `fix_input.rs`'s `mod tests`.
    use anyhow::Result;

    use super::*;

    fn entry(name: &str, conclusion: &str) -> CiErrorEntry {
        CiErrorEntry {
            check_run_name: name.to_string(),
            conclusion: conclusion.to_string(),
            output_summary: None,
            output_text: None,
        }
    }

    #[test]
    fn empty_input_renders_bare_header() {
        let bytes = materialize_ci_errors_txt(&[]);
        assert_eq!(
            bytes,
            b"# CI Failure Report\n".to_vec(),
            "empty input must render the bare header so callers that always write \
             the file see a stable byte shape",
        );
    }

    #[test]
    fn entry_without_summary_or_text_skips_those_sections() -> Result<()> {
        let bytes = materialize_ci_errors_txt(&[entry("ci/lint", "failure")]);
        let s = String::from_utf8(bytes)?;
        assert!(
            !s.contains("### Summary"),
            "missing output_summary must not emit the Summary header: {s}",
        );
        assert!(
            !s.contains("### Details"),
            "missing output_text must not emit the Details header: {s}",
        );
        assert!(s.contains("Conclusion: failure"));
        Ok(())
    }

    #[test]
    fn long_output_text_is_truncated_with_suffix() -> Result<()> {
        // Use a non-ASCII-letter byte for the payload so it cannot be
        // confused with any letter that appears in the rendered
        // markdown surroundings (`## `, `Conclusion:`, `### Details`,
        // `---`, etc.). `*` is not used by the writer's frame, so
        // counting it in the rendered output isolates the payload
        // bytes that survived truncation.
        let payload_byte = b'*';
        let long = String::from_utf8(vec![payload_byte; OUTPUT_TEXT_BUDGET + 200])?;
        let entries = vec![CiErrorEntry {
            check_run_name: "lint".to_string(),
            conclusion: "fail".to_string(),
            output_summary: None,
            output_text: Some(long),
        }];
        let bytes = materialize_ci_errors_txt(&entries);
        let s = String::from_utf8(bytes)?;
        assert!(
            s.contains(TRUNCATION_SUFFIX),
            "oversized output_text must surface the truncation suffix so the agent \
             does not treat the cut log as exhaustive",
        );
        let payload_count = s.bytes().filter(|b| *b == payload_byte).count();
        assert_eq!(
            payload_count, OUTPUT_TEXT_BUDGET,
            "truncation must keep exactly OUTPUT_TEXT_BUDGET bytes of payload \
             (rendered surroundings contain no '*' bytes by construction)",
        );
        Ok(())
    }

    #[test]
    fn truncation_respects_utf8_char_boundary() -> Result<()> {
        // Construct an input whose byte at OUTPUT_TEXT_BUDGET lands
        // inside a multi-byte UTF-8 sequence. '日' encodes to 3 bytes
        // (E6 97 A5). Pad with ASCII to within 2 bytes of the budget,
        // then append '日' so a naive byte-cut at the budget would
        // produce invalid UTF-8.
        let pad = OUTPUT_TEXT_BUDGET - 2;
        let mut input = "a".repeat(pad);
        input.push('日');
        input.push('日');
        // Total len: pad + 3 + 3 = OUTPUT_TEXT_BUDGET + 4 > budget,
        // so truncation fires. The cut must back off into the ASCII
        // region rather than splitting a code point.
        let entries = vec![CiErrorEntry {
            check_run_name: "ci/test".to_string(),
            conclusion: "failure".to_string(),
            output_summary: None,
            output_text: Some(input),
        }];
        let bytes = materialize_ci_errors_txt(&entries);
        // A `from_utf8` failure here would be the regression signal:
        // the truncation cut split a code point and produced an
        // invalid byte sequence. `?` returns that as a test failure
        // without panicking through clippy's `expect_used` lint.
        let _ = String::from_utf8(bytes)?;
        Ok(())
    }
}

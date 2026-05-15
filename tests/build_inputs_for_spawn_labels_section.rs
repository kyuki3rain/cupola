//! Integration test for issue #175 — `build_design_issue_md` must
//! render the frozen-label snapshot into a `Labels:` block (one label
//! per line) in `issue.md`, and omit the block entirely when the
//! snapshot is empty.
//!
//! Three cases are pinned:
//!
//! 1. Two ordinary labels → `Labels:\n- bug\n- help wanted\n\n` shows
//!    up between the H1 title and the body.
//! 2. Empty label list → no `Labels:` line and no extra blank between
//!    the title's trailing blank line and the body.
//! 3. A label whose name contains a comma (GitHub allows commas inside
//!    label names) → the label is emitted verbatim as one bullet, with
//!    zero ambiguity vs. a hypothetical pair of comma-separated labels.

use cupola::application::cycle::build_design_issue_md;

#[test]
fn renders_labels_section_for_non_empty_labels() {
    let labels = vec!["bug".to_string(), "help wanted".to_string()];
    let md = build_design_issue_md("My title", "The body.", &labels);

    assert_eq!(
        md, "# My title\n\nLabels:\n- bug\n- help wanted\n\nThe body.\n",
        "Labels block must appear between the H1 and the body, one label per line"
    );
}

#[test]
fn omits_labels_section_when_labels_is_empty() {
    let md = build_design_issue_md("My title", "The body.", &[]);

    assert_eq!(
        md, "# My title\n\nThe body.\n",
        "an empty labels snapshot must not emit a `Labels:` header line"
    );
    assert!(
        !md.contains("Labels:"),
        "the literal `Labels:` header must not appear when there are no labels; got:\n{md}",
    );
}

#[test]
fn label_with_comma_emits_one_bullet_verbatim() {
    // GitHub allows commas inside label names. A `", "` join would
    // collapse this into `Labels: blocked,by-#42` and become ambiguous
    // with a hypothetical pair `["blocked", "by-#42"]`. One-per-line
    // makes the rendering unambiguous.
    let labels = vec!["blocked,by-#42".to_string()];
    let md = build_design_issue_md("title", "body", &labels);

    assert!(
        md.contains("\n- blocked,by-#42\n"),
        "a label name containing a comma must round-trip verbatim as a single bullet; got:\n{md}",
    );
    // Pin the full string so a regression that double-emitted the
    // comma into a separator (e.g. `- blocked\n- by-#42`) would fail.
    assert_eq!(md, "# title\n\nLabels:\n- blocked,by-#42\n\nbody\n");
}

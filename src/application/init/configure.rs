//! `cupola init` Phase 2 — interactive configuration of the
//! required `cupola.toml` fields.
//!
//! Authoritative for: the "Phase 2 — Configure `cupola.toml`"
//! section of `docs/commands/init.md`. Runs after the Phase 1
//! bootstrap has produced (or left in place) `.cupola/cupola.toml`,
//! detects which required fields are blank, prompts the operator for
//! each, and rewrites just those lines in place so unrelated content
//! (comments, optional fields the operator uncommented by hand) is
//! preserved verbatim.
//!
//! Phase 2 is a no-op when:
//!
//! - `Config::load` already succeeds — no required field is blank,
//!   nothing to prompt for; or
//! - the caller passes `non_interactive = true`; or
//! - stdin is not a TTY *and* `non_interactive` was not requested,
//!   which `init::run_full` flags as an error before reaching here.
//!
//! See the use case's `apply` function for the full happy / error
//! matrix.

use std::fs;
use std::path::{Path, PathBuf};

use thiserror::Error;

use crate::application::init::remote_info::RemoteInfo;
use crate::application::init::{CONFIG_FILE, CUPOLA_DIR};
use crate::application::port::init_prompt::{InitPrompt, InitPromptError};

/// Outcome of [`apply`] — threaded into the [`crate::application::init::InitOutcome`]
/// rendered by the CLI so the operator sees a `config: filled (...)`
/// row when Phase 2 actually changed the file, and the `TODO` block
/// when Phase 2 was skipped despite the config still being incomplete.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ConfigureOutcome {
    /// Phase 2 did not run because the config already loaded
    /// successfully — no required field was blank.
    AlreadyValid,
    /// Phase 2 ran end-to-end and rewrote `cupola.toml` with the
    /// operator's answers.
    Filled { prompted_fields: Vec<&'static str> },
    /// Phase 2 was skipped because the caller passed
    /// `non_interactive = true`. The use case carries the list of
    /// still-blank fields so the renderer can print the documented
    /// TODO block.
    SkippedNonInteractive { blank_fields: Vec<&'static str> },
}

/// Reasons Phase 2 may fail. Distinct from `InitError` because the
/// CLI handler categorises Phase 2 errors differently — most of
/// them (prompt cancel, missing template line) are recoverable by
/// re-running `init`, whereas Phase 1 errors typically need disk /
/// permission fixes first.
#[derive(Debug, Error)]
pub enum ConfigureError {
    /// `cupola.toml` could not be read off disk. Phase 1 just wrote
    /// it, so this is unusual (concurrent rm, permissions). The CLI
    /// surfaces it verbatim with the path.
    #[error("failed to read {} for Phase 2: {source}", path.display())]
    Read {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },
    /// `cupola.toml` could not be parsed enough to identify which
    /// fields are blank. The operator likely hand-edited the file
    /// into invalid TOML between runs; Cupola refuses to rewrite
    /// hand-edited TOML silently, so this is an error the operator
    /// must fix (the doctor row's Parse hint covers the wording).
    #[error("cannot run Phase 2 against malformed cupola.toml: {0}")]
    Parse(#[from] toml::de::Error),
    /// A prompt could not be completed (Ctrl-D, I/O error).
    #[error("Phase 2 prompt aborted: {0}")]
    Prompt(#[from] InitPromptError),
    /// Found a blank required field at validation time, but the
    /// line-based editor could not locate a matching `key = ""` (or
    /// `default_branch = "main"`) line to rewrite. The operator has
    /// hand-edited the file into a shape Cupola does not know how
    /// to safely modify. Surfacing the field name lets the operator
    /// fill it manually and re-run `init`.
    #[error(
        "cannot locate a `{field} = \"\"` template line in cupola.toml to fill in. \
         Edit .cupola/cupola.toml manually to set this field and re-run cupola init."
    )]
    TemplateLineMissing { field: &'static str },
    /// Failed to write the updated `cupola.toml` back to disk.
    #[error("failed to write {} after Phase 2: {source}", path.display())]
    Write {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },
}

/// The four prompts Phase 2 may run, in the order they're asked.
///
/// Per the table in `docs/commands/init.md` "Phase 2 — Configure
/// cupola.toml". The order is human-friendly (generic project
/// settings first, then GitHub-specific). Each entry carries:
///
/// - `key`: the TOML key as it appears on its own line in the
///   template (`language` is at the top level; the three tracker
///   keys live under `[tracker]`, so they're rewritten in that
///   section's body).
/// - `prompt_label`: human-readable text shown to the operator.
/// - `template_default`: the literal value the template ships with
///   for this field. Phase 2 only prompts when the on-disk value
///   matches this default, so an operator who hand-filled the field
///   is left alone.
struct PromptSpec {
    key: &'static str,
    prompt_label: &'static str,
    template_default: &'static str,
}

const PROMPTS: &[PromptSpec] = &[
    PromptSpec {
        key: "language",
        prompt_label: "Spec generation language (e.g. en, ja, fr)",
        template_default: "",
    },
    PromptSpec {
        key: "owner",
        prompt_label: "GitHub owner (user or org)",
        template_default: "",
    },
    PromptSpec {
        key: "repo",
        prompt_label: "GitHub repository name",
        template_default: "",
    },
    PromptSpec {
        // `template_default = ""` rather than `"main"` is deliberate.
        // The bundled template ships `default_branch = "main"` —
        // a *valid* non-blank value — so the "blank required field"
        // detection in `blank_required_fields` never flags it on
        // first run. The only path that reaches a Phase 2 prompt
        // for `default_branch` is the operator blanking it
        // explicitly (`default_branch = ""`) and re-running init.
        // Looking for `default_branch = ""` here matches that one
        // state; matching `default_branch = "main"` (the doc-time
        // shape) would silently fail with `TemplateLineMissing`
        // after consuming the operator's answer.
        key: "default_branch",
        prompt_label: "Default branch",
        template_default: "",
    },
];

/// Run Phase 2 against `repo_root`'s `cupola.toml`.
///
/// Returns [`ConfigureOutcome::AlreadyValid`] when `Config::load`
/// succeeds with no validation gaps — Phase 2 is then a no-op. When
/// gaps exist, prompts the operator for each blank field via
/// `prompt`, rewrites the on-disk file in place preserving every
/// other line, and returns [`ConfigureOutcome::Filled`] naming the
/// fields touched. When `non_interactive` is set, skips the prompts
/// and returns [`ConfigureOutcome::SkippedNonInteractive`] with the
/// still-blank fields so the CLI renders the TODO block.
pub fn apply(
    repo_root: &Path,
    non_interactive: bool,
    prompt: &mut dyn InitPrompt,
) -> Result<ConfigureOutcome, ConfigureError> {
    let config_path = repo_root.join(CUPOLA_DIR).join(CONFIG_FILE);
    let blanks = blank_required_fields(&config_path)?;
    if blanks.is_empty() {
        return Ok(ConfigureOutcome::AlreadyValid);
    }
    if non_interactive {
        return Ok(ConfigureOutcome::SkippedNonInteractive {
            blank_fields: blanks,
        });
    }

    let raw = fs::read_to_string(&config_path).map_err(|source| ConfigureError::Read {
        path: config_path.clone(),
        source,
    })?;

    // Pre-flight: before prompting the operator, verify that the
    // line-based rewriter can actually find a target template line
    // for every blank field. Without this check, a user-trimmed
    // file that lacks a `[tracker]` table entirely (so `owner =
    // ""` doesn't appear on any line) would prompt for owner, eat
    // the operator's typed answer, then bail with
    // `TemplateLineMissing`. Surfacing the structural error
    // up-front keeps the operator's input from being silently
    // discarded.
    //
    // Use full-line matching (`find_template_line`) rather than
    // `raw.contains(needle)` so a stray commented-out line like
    // `# owner = ""` cannot be mistaken for the real template
    // line. Pre-flight and the rewriter share the same matcher
    // so the two stages stay in lockstep.
    for spec in PROMPTS {
        if !blanks.contains(&spec.key) {
            continue;
        }
        if find_template_line(&raw, spec.key, spec.template_default).is_none() {
            return Err(ConfigureError::TemplateLineMissing { field: spec.key });
        }
    }

    let remote = RemoteInfo::detect(repo_root);
    let mut updated = raw;
    let mut prompted: Vec<&'static str> = Vec::new();

    for spec in PROMPTS {
        if !blanks.contains(&spec.key) {
            continue;
        }
        let default = default_for(spec.key, &remote);
        let answer = prompt.prompt(spec.prompt_label, &default)?;
        // Empty response → adapter substituted the default (per
        // InitPrompt's contract), so `answer` is non-empty here.
        // The pre-flight loop above already verified the template
        // line exists, so this `expect` is structural-impossible.
        updated = rewrite_template_line(&updated, spec.key, spec.template_default, &answer)
            .ok_or(ConfigureError::TemplateLineMissing { field: spec.key })?;
        prompted.push(spec.key);
    }

    fs::write(&config_path, updated).map_err(|source| ConfigureError::Write {
        path: config_path,
        source,
    })?;

    Ok(ConfigureOutcome::Filled {
        prompted_fields: prompted,
    })
}

/// Inspect `cupola.toml` and return the list of required-field
/// names that are still blank.
///
/// Uses a permissive [`ConfigInspect`] shape rather than the strict
/// [`Config`] so a structurally incomplete file (e.g. user-edited
/// down to `language = "x"` with no `[tracker]` table) is treated
/// as "tracker fields are blank, prompt for them" rather than
/// failing with a hard parse error. The strict `Config::validate`
/// constraints (polling_interval_secs > 0, etc.) are out of scope
/// for Phase 2 — `cupola doctor`'s `config` row is the place that
/// surfaces those, and PR #235's content-aware hint already covers
/// them.
///
/// A genuine TOML syntax error (the file is not parseable at all)
/// propagates as [`ConfigureError::Parse`], which the CLI surfaces
/// verbatim — the doctor row's Parse hint covers what the operator
/// should do next.
fn blank_required_fields(path: &Path) -> Result<Vec<&'static str>, ConfigureError> {
    let raw = match fs::read_to_string(path) {
        Ok(s) => s,
        Err(source) if source.kind() == std::io::ErrorKind::NotFound => {
            // Phase 1 should have created the file. If we got here
            // without it the harness has a different problem; treat
            // every required field as blank so the prompt loop in
            // `apply` runs the pre-flight check, which then surfaces
            // the missing file as `ConfigureError::Read` on the
            // `fs::read_to_string(&config_path)` call (the rewrite
            // step itself is never reached because the pre-flight
            // bails first).
            return Ok(PROMPTS.iter().map(|p| p.key).collect());
        }
        Err(source) => {
            return Err(ConfigureError::Read {
                path: path.to_path_buf(),
                source,
            });
        }
    };
    let inspect: ConfigInspect = toml::from_str(&raw)?;
    let mut blanks: Vec<&'static str> = Vec::new();
    if inspect.language.trim().is_empty() {
        blanks.push("language");
    }
    if let Some(t) = inspect.tracker.as_ref() {
        if t.owner.trim().is_empty() {
            blanks.push("owner");
        }
        if t.repo.trim().is_empty() {
            blanks.push("repo");
        }
        if t.default_branch.trim().is_empty() {
            blanks.push("default_branch");
        }
    } else {
        // Missing `[tracker]` table entirely — treat all three
        // tracker fields as blank so the prompts run.
        blanks.push("owner");
        blanks.push("repo");
        blanks.push("default_branch");
    }
    Ok(blanks)
}

/// Minimal shape used solely to read the four required fields off a
/// `cupola.toml` that failed full validation. Tolerates missing
/// optional fields so a partially-edited config does not crash the
/// inspector.
#[derive(serde::Deserialize)]
struct ConfigInspect {
    #[serde(default)]
    language: String,
    #[serde(default)]
    tracker: Option<TrackerInspect>,
}

#[derive(serde::Deserialize)]
struct TrackerInspect {
    #[serde(default)]
    owner: String,
    #[serde(default)]
    repo: String,
    #[serde(default)]
    default_branch: String,
}

/// Choose the default value rendered in the prompt's `[brackets]`
/// for a given key. The remote-info detection is best-effort; when
/// it does not yield a value, falls back to the documented per-field
/// default from `docs/commands/init.md`.
fn default_for(key: &str, remote: &RemoteInfo) -> String {
    match key {
        "language" => "en".to_string(),
        "owner" => remote.owner.clone().unwrap_or_default(),
        "repo" => remote.repo.clone().unwrap_or_default(),
        "default_branch" => remote
            .default_branch
            .clone()
            .unwrap_or_else(|| "main".into()),
        _ => String::new(),
    }
}

/// Locate the first line in `raw` that matches the
/// `{key} = "{template_default}"` template shape exactly, ignoring
/// leading whitespace. Returns `(line_start_byte_offset,
/// content_after_leading_whitespace_byte_offset, trailing_byte_offset)`
/// — enough state for the caller to splice in a replacement
/// without disturbing the indentation or anything after the line.
///
/// Lines that begin with `#` (TOML comment) after any leading
/// whitespace are skipped: a stray `# owner = ""` comment must not
/// be mistaken for the real template line. Trailing whitespace on
/// the line is tolerated — operators sometimes copy values out
/// of editors that auto-add trailing spaces.
///
/// Used by both the Phase 2 pre-flight (which only cares whether
/// the line exists) and the rewriter (which needs the exact byte
/// positions to splice). Sharing the matcher keeps the two stages
/// in lockstep.
fn find_template_line(
    raw: &str,
    key: &str,
    template_default: &str,
) -> Option<(usize, usize, usize)> {
    let needle = format!("{key} = \"{template_default}\"");
    let mut cursor = 0usize;
    for line in raw.split_inclusive('\n') {
        let line_len = line.len();
        let line_start = cursor;
        cursor += line_len;
        // Strip the trailing `\n` (if any) so we can match the
        // line content with trailing whitespace tolerated.
        let trimmed_end = line.trim_end_matches('\n');
        let leading_ws = trimmed_end.len() - trimmed_end.trim_start().len();
        let content = &trimmed_end[leading_ws..];
        // Skip comments: any line whose first non-whitespace char
        // is `#`.
        if content.starts_with('#') {
            continue;
        }
        // Allow optional trailing whitespace after the needle.
        let trimmed_content = content.trim_end();
        if trimmed_content == needle {
            let content_start = line_start + leading_ws;
            let content_end = content_start + content.trim_end().len();
            return Some((line_start, content_start, content_end));
        }
    }
    None
}

/// Replace the first matching `{key} = "{template_default}"` line
/// in `raw` with `{key} = "{value}"` (preserving the line's leading
/// whitespace and anything that followed the line). Returns `None`
/// when no matching line is found.
///
/// Uses [`find_template_line`] so a stray `# owner = ""` comment
/// or a substring inside an unrelated table cannot be mistaken
/// for the real line — see that helper's doc for the matcher
/// rules. Combined with the Phase 2 pre-flight in `apply`, this
/// means an operator who hand-edited the file into a shape Cupola
/// does not recognise gets a clean `TemplateLineMissing` error
/// rather than a silently corrupt rewrite.
///
/// The TOML escape surface for the *answer* is intentionally narrow:
/// the four prompted values are short user-typed strings (language
/// code, GitHub owner/repo, branch name). For safety, we still
/// escape backslash and double-quote so a pathological answer
/// cannot break out of the string and inject TOML.
fn rewrite_template_line(
    raw: &str,
    key: &str,
    template_default: &str,
    value: &str,
) -> Option<String> {
    let (_line_start, content_start, content_end) = find_template_line(raw, key, template_default)?;
    let escaped = value.replace('\\', "\\\\").replace('"', "\\\"");
    let replacement = format!("{key} = \"{escaped}\"");
    let mut out = String::with_capacity(raw.len() + replacement.len());
    out.push_str(&raw[..content_start]);
    out.push_str(&replacement);
    out.push_str(&raw[content_end..]);
    Some(out)
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use super::*;
    use crate::application::config::Config;

    /// Scripted `InitPrompt` that returns canned answers in order.
    /// Records every prompt label / default pair for the assertions.
    struct ScriptedPrompt {
        answers: Vec<String>,
        calls: Vec<(String, String)>,
        idx: usize,
    }

    impl ScriptedPrompt {
        fn new(answers: Vec<&str>) -> Self {
            Self {
                answers: answers.into_iter().map(String::from).collect(),
                calls: Vec::new(),
                idx: 0,
            }
        }
    }

    impl InitPrompt for ScriptedPrompt {
        fn prompt(&mut self, field: &str, default: &str) -> Result<String, InitPromptError> {
            self.calls.push((field.into(), default.into()));
            let answer = self
                .answers
                .get(self.idx)
                .cloned()
                .expect("script ran out of answers");
            self.idx += 1;
            Ok(answer)
        }
    }

    fn write_template(repo: &Path) {
        let cupola = repo.join(".cupola");
        fs::create_dir_all(&cupola).unwrap();
        fs::write(
            cupola.join("cupola.toml"),
            r#"language = ""

# polling_interval_secs = 60

[tracker]
kind = "github"
owner = ""
repo = ""
default_branch = "main"

[[agent.runners]]
id = "primary"
kind = "claude-code"
priority = 100
max_concurrent = 1

[log]
level = "info"
"#,
        )
        .unwrap();
    }

    #[test]
    fn apply_against_already_valid_config_is_a_no_op() {
        let tmp = tempfile::TempDir::new().unwrap();
        let cupola = tmp.path().join(".cupola");
        fs::create_dir_all(&cupola).unwrap();
        fs::write(
            cupola.join("cupola.toml"),
            r#"language = "en"
[tracker]
kind = "github"
owner = "kyuki3rain"
repo = "cupola"
default_branch = "main"
"#,
        )
        .unwrap();
        let mut prompt = ScriptedPrompt::new(Vec::new());
        let outcome = apply(tmp.path(), false, &mut prompt).unwrap();
        assert_eq!(outcome, ConfigureOutcome::AlreadyValid);
        assert!(prompt.calls.is_empty(), "no prompts should have fired");
    }

    #[test]
    fn apply_against_blank_template_prompts_in_documented_order_and_rewrites_file() {
        let tmp = tempfile::TempDir::new().unwrap();
        write_template(tmp.path());
        // The bundled template ships `default_branch = "main"` —
        // that's already a valid value, so `Config::validate` does
        // not flag it as blank and Phase 2 must not prompt for it on
        // first run. Operators who want a different default branch
        // either edit the file by hand or blank the value and re-run
        // `init` (which then triggers the prompt). Only the three
        // genuinely blank required fields get asked.
        let mut prompt = ScriptedPrompt::new(vec!["ja", "kyuki3rain", "cupola"]);
        let outcome = apply(tmp.path(), false, &mut prompt).unwrap();
        assert_eq!(
            outcome,
            ConfigureOutcome::Filled {
                prompted_fields: vec!["language", "owner", "repo"],
            },
        );
        let labels: Vec<&str> = prompt.calls.iter().map(|(l, _)| l.as_str()).collect();
        assert_eq!(
            labels,
            vec![
                "Spec generation language (e.g. en, ja, fr)",
                "GitHub owner (user or org)",
                "GitHub repository name",
            ],
        );
        // The file is now Config::load-valid.
        Config::load(tmp.path().join(".cupola/cupola.toml"))
            .expect("config must load after Phase 2");
    }

    #[test]
    fn apply_re_run_after_filled_does_not_prompt_again() {
        let tmp = tempfile::TempDir::new().unwrap();
        write_template(tmp.path());
        // Only three prompts because the template's `default_branch
        // = "main"` is already valid; see the other test for the
        // rationale.
        let mut p1 = ScriptedPrompt::new(vec!["en", "o", "r"]);
        apply(tmp.path(), false, &mut p1).unwrap();
        let mut p2 = ScriptedPrompt::new(Vec::new());
        let outcome = apply(tmp.path(), false, &mut p2).unwrap();
        assert_eq!(outcome, ConfigureOutcome::AlreadyValid);
        assert!(p2.calls.is_empty(), "re-run must not prompt");
    }

    #[test]
    fn apply_non_interactive_against_blank_template_reports_blanks_without_prompting() {
        let tmp = tempfile::TempDir::new().unwrap();
        write_template(tmp.path());
        let mut prompt = ScriptedPrompt::new(Vec::new());
        let outcome = apply(tmp.path(), true, &mut prompt).unwrap();
        match outcome {
            ConfigureOutcome::SkippedNonInteractive { blank_fields } => {
                // The template's `default_branch = "main"` is a valid
                // value already — only the three genuinely blank
                // required fields show up here.
                assert_eq!(blank_fields, vec!["language", "owner", "repo"]);
            }
            other => panic!("expected SkippedNonInteractive, got {other:?}"),
        }
        assert!(prompt.calls.is_empty(), "non-interactive must not prompt");
        // The file must remain unchanged — operators opt in to the
        // hand-edit path here, and Phase 2 must respect that.
        let after = fs::read_to_string(tmp.path().join(".cupola/cupola.toml")).unwrap();
        assert!(after.contains("language = \"\""));
        assert!(after.contains("owner = \"\""));
    }

    #[test]
    fn apply_only_prompts_for_still_blank_fields_when_some_pre_filled() {
        let tmp = tempfile::TempDir::new().unwrap();
        let cupola = tmp.path().join(".cupola");
        fs::create_dir_all(&cupola).unwrap();
        // Operator pre-filled `language` and `owner` but left
        // `repo` and `default_branch` at template defaults.
        fs::write(
            cupola.join("cupola.toml"),
            r#"language = "ja"
[tracker]
kind = "github"
owner = "kyuki3rain"
repo = ""
default_branch = "main"
"#,
        )
        .unwrap();
        // Only `repo` is at template default (`""`). `default_branch
        // = "main"` matches the template seed too, but it's a *valid*
        // value — `Config::load` accepts it. Phase 2 prompts only
        // for blank-or-template-default required fields that fail
        // validation, so only `repo` should be prompted here.
        let mut prompt = ScriptedPrompt::new(vec!["cupola"]);
        let outcome = apply(tmp.path(), false, &mut prompt).unwrap();
        assert_eq!(
            outcome,
            ConfigureOutcome::Filled {
                prompted_fields: vec!["repo"],
            },
        );
        let labels: Vec<&str> = prompt.calls.iter().map(|(l, _)| l.as_str()).collect();
        assert_eq!(labels, vec!["GitHub repository name"]);
    }

    /// Regression guard: a stray commented-out line like
    /// `# owner = ""` must NOT be matched by the rewriter. Before
    /// the line-based matcher landed, `raw.contains("owner = \"\"")`
    /// would have returned `true` for the comment, leading to a
    /// silent rewrite of the comment text while leaving the real
    /// blank field untouched.
    #[test]
    fn rewrite_template_line_skips_commented_out_lines() {
        let raw = "# owner = \"\"\nowner = \"\"\n";
        let out = rewrite_template_line(raw, "owner", "", "real").unwrap();
        // The comment line is preserved verbatim; the second line
        // (the real template line) is rewritten.
        assert_eq!(out, "# owner = \"\"\nowner = \"real\"\n");
    }

    /// Indented template lines (e.g. inside a table that was
    /// formatted with two-space indentation by an editor on save)
    /// must still match. The matcher tolerates leading whitespace.
    #[test]
    fn rewrite_template_line_tolerates_leading_whitespace() {
        let raw = "  owner = \"\"\n";
        let out = rewrite_template_line(raw, "owner", "", "real").unwrap();
        assert_eq!(out, "  owner = \"real\"\n");
    }

    /// A line that has trailing whitespace after the matched
    /// content (some editors add this on save) still matches.
    /// Trailing whitespace is preserved on rewrite — the matcher
    /// only replaces the `{key} = "{value}"` span, leaving
    /// everything before (leading whitespace) and after (trailing
    /// whitespace, line terminator) untouched.
    #[test]
    fn rewrite_template_line_tolerates_trailing_whitespace() {
        let raw = "owner = \"\"   \n";
        let out = rewrite_template_line(raw, "owner", "", "real").unwrap();
        assert_eq!(out, "owner = \"real\"   \n");
    }

    #[test]
    fn rewrite_template_line_returns_none_when_pattern_missing() {
        // If the operator hand-edited the file into a shape that no
        // longer has `repo = ""`, Phase 2 must NOT silently rewrite
        // some other line. The use case surfaces this as
        // `ConfigureError::TemplateLineMissing` so the operator can
        // fill the field by hand.
        let raw = "repo = \"already-set\"\n";
        let out = rewrite_template_line(raw, "repo", "", "x");
        assert!(out.is_none());
    }

    #[test]
    fn rewrite_template_line_escapes_quotes_and_backslashes() {
        let raw = "owner = \"\"\n";
        let out = rewrite_template_line(raw, "owner", "", r#"weird"name\with"#).unwrap();
        assert_eq!(out, "owner = \"weird\\\"name\\\\with\"\n");
    }

    /// Pre-flight check regression guard. A user-trimmed config
    /// missing the `[tracker]` table entirely had previously caused
    /// `apply` to prompt for `owner` / `repo` / `default_branch`,
    /// silently swallow the operator's typed answers, and only THEN
    /// bail with `TemplateLineMissing`. The pre-flight loop in
    /// `apply` must surface the structural error before the prompt
    /// loop runs.
    #[test]
    fn apply_against_file_missing_tracker_table_errors_before_prompting() {
        let tmp = tempfile::TempDir::new().unwrap();
        let cupola = tmp.path().join(".cupola");
        fs::create_dir_all(&cupola).unwrap();
        // No `[tracker]` table at all — the operator deleted it.
        // `blank_required_fields` flags owner / repo / default_branch
        // as blank, but the rewriter would never find the matching
        // template lines.
        fs::write(cupola.join("cupola.toml"), "language = \"\"\n").unwrap();
        let mut prompt = ScriptedPrompt::new(vec!["en", "x", "y"]);
        let result = apply(tmp.path(), false, &mut prompt);
        match result {
            Err(ConfigureError::TemplateLineMissing { field }) => {
                // The pre-flight check examines fields in PROMPTS
                // order; `language` is found (it has `language =
                // ""` on disk), so it skips. The first missing
                // template line is `owner = ""`, which becomes the
                // error's field name. The exact field doesn't
                // matter much — what matters is the error fires
                // BEFORE the prompt loop, so no prompt was issued.
                assert!(
                    matches!(field, "owner" | "repo" | "default_branch"),
                    "expected one of the tracker fields, got {field}",
                );
            }
            other => panic!("expected TemplateLineMissing, got {other:?}"),
        }
        assert!(
            prompt.calls.is_empty(),
            "no prompt must fire when the pre-flight detects a structural gap: {:?}",
            prompt.calls,
        );
    }
}

//! Bundled Claude Code skill files installed by `cupola init`.
//!
//! Authoritative for: R-AR.8, R-AR.10 (skill installation paths) and the
//! "assets:" line in `docs/commands/init.md`. The assets module owns the
//! version constant compared by `cupola doctor` so the writer (`init`)
//! and the reader (`doctor`) cannot drift out of sync.

/// Literal-string version of the bundled asset set. `cupola doctor`
/// compares this against `.cupola/settings/.version` byte-for-byte
/// (per `docs/commands/doctor.md`'s "literal match, not semver"
/// caveat) — bumping the bundle means bumping this constant in lockstep.
pub const BUNDLED_VERSION: &str = "v0.1.0";

/// Path under `repo_root` where Claude Code skill files are installed.
/// Mirrors the table in `docs/architecture/agent-runner.md` "Skill
/// installation".
pub const SKILLS_RELATIVE_DIR: &str = ".claude/commands/cupola";

/// Subdirectory under `.cupola/` that holds bundled non-skill assets
/// (rules, templates, the `.version` marker). Only the directory and the
/// `.version` file are materialised by this slice; rule and template
/// installation lands in a follow-up.
pub const SETTINGS_SUBDIR: &str = "settings";

/// Filename written under `.cupola/settings/` to record which bundled
/// asset version is currently materialised.
pub const VERSION_FILE: &str = ".version";

/// One bundled skill file: the relative path under
/// [`SKILLS_RELATIVE_DIR`] and the embedded contents to materialise.
pub struct Skill {
    pub relative_path: &'static str,
    pub contents: &'static str,
}

/// All four Claude Code skill files installed by `cupola init`.
///
/// Mapping (per `docs/architecture/agent-runner.md` "Skill installation"):
///
/// - `design`        → `spec-design.md`
/// - `impl`          → `spec-impl.md`
/// - `design-fix`/`impl-fix` → `fix.md` (shared)
/// - `steering`      → `steering.md`
pub const SKILLS: &[Skill] = &[
    Skill {
        relative_path: "spec-design.md",
        contents: include_str!("assets/spec-design.md"),
    },
    Skill {
        relative_path: "spec-impl.md",
        contents: include_str!("assets/spec-impl.md"),
    },
    Skill {
        relative_path: "fix.md",
        contents: include_str!("assets/fix.md"),
    },
    Skill {
        relative_path: "steering.md",
        contents: include_str!("assets/steering.md"),
    },
];

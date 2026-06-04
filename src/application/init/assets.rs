//! Bundled assets installed by `cupola init`.
//!
//! Authoritative for: R-AR.8, R-AR.10 (skill installation paths), the
//! "assets:" line in `docs/commands/init.md`, and the
//! `.cupola/settings/{rules,templates}` rows of the `--upgrade` table
//! in the same document. The assets module owns the version constant
//! compared by `cupola doctor` so the writer (`init`) and the reader
//! (`doctor`) cannot drift out of sync.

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
/// (rules, templates, the `.version` marker).
pub const SETTINGS_SUBDIR: &str = "settings";

/// Subdirectory under `.cupola/settings/` that holds bundled rule
/// markdown files used by the design and impl skills. Listed in
/// `docs/commands/init.md`'s `--upgrade` table as Cupola-managed.
pub const SETTINGS_RULES_SUBDIR: &str = "rules";

/// Subdirectory under `.cupola/settings/` that holds bundled template
/// scaffolds (spec docs, steering material). Listed in
/// `docs/commands/init.md`'s `--upgrade` table as Cupola-managed.
pub const SETTINGS_TEMPLATES_SUBDIR: &str = "templates";

/// Filename written under `.cupola/settings/` to record which bundled
/// asset version is currently materialised.
pub const VERSION_FILE: &str = ".version";

/// One bundled file: the relative path under its parent directory and
/// the embedded contents to materialise. Used for skill files, rule
/// markdown, and template scaffolds — all of which share the same
/// shape (`include_str!`-bound bytes written verbatim at a path
/// relative to a parent directory).
pub struct BundledFile {
    pub relative_path: &'static str,
    pub contents: &'static str,
}

/// Backwards-compatible alias for the bundled-skill shape. The
/// `Skill` name remains in the public surface so existing references
/// (e.g. older test crates that imported it by name) keep compiling.
pub type Skill = BundledFile;

/// All four Claude Code skill files installed by `cupola init`.
///
/// Mapping (per `docs/architecture/agent-runner.md` "Skill installation"):
///
/// - `design`        → `spec-design.md`
/// - `impl`          → `spec-impl.md`
/// - `design-fix`/`impl-fix` → `fix.md` (shared)
/// - `steering`      → `steering.md`
pub const SKILLS: &[BundledFile] = &[
    BundledFile {
        relative_path: "spec-design.md",
        contents: include_str!("assets/spec-design.md"),
    },
    BundledFile {
        relative_path: "spec-impl.md",
        contents: include_str!("assets/spec-impl.md"),
    },
    BundledFile {
        relative_path: "fix.md",
        contents: include_str!("assets/fix.md"),
    },
    BundledFile {
        relative_path: "steering.md",
        contents: include_str!("assets/steering.md"),
    },
];

/// All bundled rule files installed under `.cupola/settings/rules/`.
///
/// Each file is `include_str!`-embedded so the bytes the binary writes
/// at `init` time are pinned at build time. Listed in
/// `docs/commands/init.md`'s `--upgrade` table as Cupola-managed, which
/// means `--upgrade` rewrites them when the on-disk content drifts.
pub const SETTINGS_RULES: &[BundledFile] = &[
    BundledFile {
        relative_path: "design-discovery-full.md",
        contents: include_str!("assets/settings/rules/design-discovery-full.md"),
    },
    BundledFile {
        relative_path: "design-discovery-light.md",
        contents: include_str!("assets/settings/rules/design-discovery-light.md"),
    },
    BundledFile {
        relative_path: "design-principles.md",
        contents: include_str!("assets/settings/rules/design-principles.md"),
    },
    BundledFile {
        relative_path: "design-review.md",
        contents: include_str!("assets/settings/rules/design-review.md"),
    },
    BundledFile {
        relative_path: "ears-format.md",
        contents: include_str!("assets/settings/rules/ears-format.md"),
    },
    BundledFile {
        relative_path: "gap-analysis.md",
        contents: include_str!("assets/settings/rules/gap-analysis.md"),
    },
    BundledFile {
        relative_path: "steering-principles.md",
        contents: include_str!("assets/settings/rules/steering-principles.md"),
    },
    BundledFile {
        relative_path: "tasks-generation.md",
        contents: include_str!("assets/settings/rules/tasks-generation.md"),
    },
    BundledFile {
        relative_path: "tasks-parallel-analysis.md",
        contents: include_str!("assets/settings/rules/tasks-parallel-analysis.md"),
    },
];

/// All bundled template files installed under
/// `.cupola/settings/templates/`. Paths are intentionally nested
/// (`specs/...`, `steering/...`, `steering-custom/...`) so they
/// materialise under the same layout the legacy implementation shipped and the
/// design/impl skills already expect.
pub const SETTINGS_TEMPLATES: &[BundledFile] = &[
    BundledFile {
        relative_path: "specs/design.md",
        contents: include_str!("assets/settings/templates/specs/design.md"),
    },
    BundledFile {
        relative_path: "specs/init.json",
        contents: include_str!("assets/settings/templates/specs/init.json"),
    },
    BundledFile {
        relative_path: "specs/requirements-init.md",
        contents: include_str!("assets/settings/templates/specs/requirements-init.md"),
    },
    BundledFile {
        relative_path: "specs/requirements.md",
        contents: include_str!("assets/settings/templates/specs/requirements.md"),
    },
    BundledFile {
        relative_path: "specs/research.md",
        contents: include_str!("assets/settings/templates/specs/research.md"),
    },
    BundledFile {
        relative_path: "specs/tasks.md",
        contents: include_str!("assets/settings/templates/specs/tasks.md"),
    },
    BundledFile {
        relative_path: "steering/product.md",
        contents: include_str!("assets/settings/templates/steering/product.md"),
    },
    BundledFile {
        relative_path: "steering/structure.md",
        contents: include_str!("assets/settings/templates/steering/structure.md"),
    },
    BundledFile {
        relative_path: "steering/tech.md",
        contents: include_str!("assets/settings/templates/steering/tech.md"),
    },
    BundledFile {
        relative_path: "steering-custom/api-standards.md",
        contents: include_str!("assets/settings/templates/steering-custom/api-standards.md"),
    },
    BundledFile {
        relative_path: "steering-custom/authentication.md",
        contents: include_str!("assets/settings/templates/steering-custom/authentication.md"),
    },
    BundledFile {
        relative_path: "steering-custom/database.md",
        contents: include_str!("assets/settings/templates/steering-custom/database.md"),
    },
    BundledFile {
        relative_path: "steering-custom/deployment.md",
        contents: include_str!("assets/settings/templates/steering-custom/deployment.md"),
    },
    BundledFile {
        relative_path: "steering-custom/error-handling.md",
        contents: include_str!("assets/settings/templates/steering-custom/error-handling.md"),
    },
    BundledFile {
        relative_path: "steering-custom/security.md",
        contents: include_str!("assets/settings/templates/steering-custom/security.md"),
    },
    BundledFile {
        relative_path: "steering-custom/testing.md",
        contents: include_str!("assets/settings/templates/steering-custom/testing.md"),
    },
];

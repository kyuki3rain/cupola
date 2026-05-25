//! `cupola init` first-run bootstrap.
//!
//! Authoritative for: R-CMD.1.
//!
//! See `docs/commands/init.md`. This use case creates `.cupola/` and the
//! artifacts that the daemon needs to come up cleanly: an idempotently
//! migrated SQLite database, a config template the user must fill in, a
//! runtime-files `.gitignore`, an empty `specs/` directory, the bundled
//! Claude Code skill files under `.claude/commands/cupola/`, and the
//! `.cupola/settings/` directory with a pinned asset-version marker.
//! Runtime directories such as `.cupola/logs/` are intentionally *not*
//! created here — those are owned by `cupola start` so that re-running
//! `init` cannot resurrect log files the user just cleaned up.

pub mod assets;
pub mod configure;
pub mod labels;
pub mod remote_info;

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use thiserror::Error;

use crate::adapter::outbound::sqlite::{self, SqliteBootstrapError};
use crate::application::daemon_gate::{self, DaemonGateError};
use crate::application::port::process_alive::ProcessAlivePort;

/// Directory name that hosts every Cupola-managed file inside a repository.
pub const CUPOLA_DIR: &str = ".cupola";
/// Filename of the SQLite control-plane database.
pub const DATABASE_FILE: &str = "cupola.db";
/// Filename of the per-repository configuration template.
pub const CONFIG_FILE: &str = "cupola.toml";
/// Filename of the `.gitignore` covering runtime files inside `.cupola/`.
pub const GITIGNORE_FILE: &str = ".gitignore";
/// Subdirectory that holds per-feature spec scaffolds.
pub const SPECS_DIR: &str = "specs";
/// PID file that the daemon uses to signal it is currently running.
pub const PID_FILE: &str = "cupola.pid";

/// Default `cupola.toml` template generated on first-run init.
///
/// Required fields are left blank so `Config::load` will reject the file
/// until the user fills them in; optional fields are commented examples.
const CONFIG_TEMPLATE: &str = include_str!("init/cupola.toml.template");

/// Default `.cupola/.gitignore` covering runtime files. The same file is
/// replicated to each worktree, which is why `inputs/` is listed too.
const GITIGNORE_TEMPLATE: &str = include_str!("init/cupola.gitignore.template");

#[derive(Debug, Error)]
pub enum InitError {
    #[error("not inside a git repository (no .git directory found at or above {})", start.display())]
    NotInGitRepo { start: PathBuf },
    #[error(
        "cupola daemon appears to be running (pid={pid}, {}); run `cupola stop` first",
        pid_path.display()
    )]
    DaemonRunning { pid_path: PathBuf, pid: u32 },
    #[error("failed to inspect daemon PID file: {source}")]
    PidFileInspect {
        #[source]
        source: DaemonGateError,
    },
    #[error("failed to create directory {}: {source}", path.display())]
    CreateDir {
        path: PathBuf,
        #[source]
        source: io::Error,
    },
    #[error("failed to write file {}: {source}", path.display())]
    Write {
        path: PathBuf,
        #[source]
        source: io::Error,
    },
    #[error("failed to read file {}: {source}", path.display())]
    Read {
        path: PathBuf,
        #[source]
        source: io::Error,
    },
    #[error("failed to inspect path {}: {source}", path.display())]
    Stat {
        path: PathBuf,
        #[source]
        source: io::Error,
    },
    #[error(
        "expected {} to be a {expected}, but it already exists as something else",
        path.display()
    )]
    UnexpectedKind {
        path: PathBuf,
        expected: ArtifactKind,
    },
    #[error("failed to bootstrap database: {source}")]
    Database {
        #[source]
        source: SqliteBootstrapError,
    },
}

/// Kind of artifact that an init step expected to find on disk. Used by
/// [`InitError::UnexpectedKind`] when a path already exists but is the wrong
/// kind (e.g. `.cupola/cupola.toml` is a directory, or `.cupola/specs` is a
/// regular file). Catching this at init time turns a confusing IO failure
/// later in the daemon into an actionable error up front.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ArtifactKind {
    File,
    Directory,
}

impl std::fmt::Display for ArtifactKind {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let label = match self {
            Self::File => "regular file",
            Self::Directory => "directory",
        };
        f.write_str(label)
    }
}

impl From<SqliteBootstrapError> for InitError {
    fn from(source: SqliteBootstrapError) -> Self {
        Self::Database { source }
    }
}

/// Whether an init step had to create a fresh artifact, found one already
/// present, or overwrote a Cupola-managed file whose contents had drifted
/// from the bundled version. Tracking this lets the CLI render
/// `created` / `exists` / `upgraded` per `docs/commands/init.md` without
/// re-stat'ing the filesystem, and lets `--upgrade` tests assert "this
/// file was actually rewritten" instead of just "the post-state matches
/// the bundle".
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ItemStatus {
    Created,
    Existed,
    /// File pre-existed but its contents differed from the embedded
    /// bundle and `cupola init --upgrade` rewrote it. Only reachable on
    /// `--upgrade` runs against Cupola-managed files; user-owned files
    /// (e.g. `.cupola/cupola.toml`, anything under `.cupola/specs/`)
    /// never carry this status.
    Upgraded,
}

/// Result of one successful init invocation. Paths are absolute so callers
/// can render them or pass them straight to follow-up operations.
#[derive(Debug, Clone)]
pub struct InitOutcome {
    pub cupola_dir: PathBuf,
    pub database_path: PathBuf,
    pub config_path: PathBuf,
    pub config_status: ItemStatus,
    pub gitignore_path: PathBuf,
    pub gitignore_status: ItemStatus,
    pub specs_path: PathBuf,
    pub specs_status: ItemStatus,
    pub assets: AssetReport,
}

/// Result of installing the bundled Claude Code skill files plus the
/// `.cupola/settings/` directory tree (its `.version` marker, the
/// `rules/` rule markdown, and the `templates/` template scaffolds).
/// Threaded out of `run` so the CLI can render per-file status and
/// tests can assert what was created without re-stat'ing the
/// filesystem.
#[derive(Debug, Clone)]
pub struct AssetReport {
    pub skills_dir: PathBuf,
    pub skills: Vec<BundledFileStatus>,
    pub settings_dir: PathBuf,
    pub settings_status: ItemStatus,
    pub version_path: PathBuf,
    pub version_status: ItemStatus,
    /// Per-file outcome under `.cupola/settings/rules/`. Mirrors the
    /// `--upgrade` table in `docs/commands/init.md`: every entry is
    /// Cupola-managed, so on `--upgrade` runs a drifted file moves
    /// from `Existed` to `Upgraded`.
    pub rules_dir: PathBuf,
    pub rules: Vec<BundledFileStatus>,
    /// Per-file outcome under `.cupola/settings/templates/`. Paths
    /// inside the `BundledFileStatus` include the nested subdirectory
    /// (`specs/...`, `steering/...`, `steering-custom/...`) so callers
    /// rendering the report don't need to know the layout.
    pub templates_dir: PathBuf,
    pub templates: Vec<BundledFileStatus>,
    /// Literal-string version recorded in `.cupola/settings/.version`
    /// when the file is freshly written. A pre-existing `.version`
    /// (status `Existed`) may legitimately disagree with this value —
    /// that mismatch is what `cupola doctor` surfaces as
    /// "<old> → <bundled> available".
    pub bundled_version: &'static str,
}

/// Per-file installation outcome for a bundled asset inside an
/// [`AssetReport`]. Used for skill files, rules, and templates — they
/// share the "absolute path + how the write went" shape.
#[derive(Debug, Clone)]
pub struct BundledFileStatus {
    pub path: PathBuf,
    pub status: ItemStatus,
}

/// Backwards-compatible alias for the per-skill status type. Existing
/// callers that imported `SkillStatus` by name keep compiling against
/// the renamed [`BundledFileStatus`] shape.
pub type SkillStatus = BundledFileStatus;

/// Execute the init flow against a known repository root.
///
/// `repo_root` must be the directory that owns `.git/`. The CLI is
/// responsible for walking up from the user's cwd to find it; keeping that
/// concern out of the use case lets tests target a known root directly and
/// avoids leaking process-global state (cwd) into application logic.
///
/// `upgrade == true` mirrors `cupola init --upgrade` per
/// `docs/commands/init.md`: Cupola-managed files (`.cupola/.gitignore`,
/// skill files under `.claude/commands/cupola/`, the
/// `.cupola/settings/.version` marker) whose on-disk contents differ
/// from the embedded bundle are overwritten; user-owned files
/// (`.cupola/cupola.toml`, anything under `.cupola/specs/`) are always
/// skipped.
/// `upgrade == false` is the default first-run-only behaviour: missing
/// files are created, present files are left alone regardless of
/// content.
pub fn run<A>(
    repo_root: impl AsRef<Path>,
    upgrade: bool,
    alive: &A,
) -> Result<InitOutcome, InitError>
where
    A: ProcessAlivePort + ?Sized,
{
    let repo_root = repo_root.as_ref();
    let cupola_dir = repo_root.join(CUPOLA_DIR);

    // Refuse to run while a daemon is presumed alive. We check this before
    // creating .cupola so the very first init in a fresh repo can never
    // trip the guard. A stale PID file (parseable but dead, or
    // unparseable) is cleaned up here so the operator does not have to
    // hand-delete it before re-running init.
    refuse_if_daemon_running(&cupola_dir, alive)?;

    create_dir_all(&cupola_dir)?;

    let database_path = cupola_dir.join(DATABASE_FILE);
    bootstrap_database(&database_path)?;

    // `cupola.toml` is user-owned per `docs/commands/init.md`'s
    // `--upgrade` table: even when the operator opted into an upgrade,
    // their tracker config and any hand-tuned overrides must survive.
    let config_path = cupola_dir.join(CONFIG_FILE);
    let config_status = create_file_if_absent(&config_path, CONFIG_TEMPLATE)?;

    // `.cupola/.gitignore` is Cupola-managed: the template lists the
    // exact set of runtime files we want ignored, so a stale template
    // (e.g. older bundle missing `worktrees/`) needs to be refreshed by
    // `--upgrade`.
    let gitignore_path = cupola_dir.join(GITIGNORE_FILE);
    let gitignore_status = create_or_upgrade_file(&gitignore_path, GITIGNORE_TEMPLATE, upgrade)?;

    let specs_path = cupola_dir.join(SPECS_DIR);
    let specs_status = create_dir_if_absent(&specs_path)?;

    let assets = install_assets(repo_root, upgrade)?;

    Ok(InitOutcome {
        cupola_dir,
        database_path,
        config_path,
        config_status,
        gitignore_path,
        gitignore_status,
        specs_path,
        specs_status,
        assets,
    })
}

/// Phase 1 + Phase 2 orchestrator. Runs the existing filesystem /
/// asset bootstrap (`run`) then, when the resulting `cupola.toml`
/// still has blank required fields, drives the Phase 2 interactive
/// prompts via the supplied `InitPrompt` impl.
///
/// `non_interactive == true` skips Phase 2 entirely; the caller is
/// expected to be running in CI / scripted mode. The Phase 2
/// outcome is threaded back through [`FullInitOutcome`] so the CLI
/// can render the `config: filled (...)` row or the documented TODO
/// block (per `docs/commands/init.md`'s Output section).
///
/// Phase 3 (label ensure) is intentionally NOT called from here.
/// It is the CLI handler's job (`run_init_from_cwd` in
/// `adapter/inbound/cli.rs`) to construct a tracker via
/// `build_tracker(&cfg)`, probe it, and dispatch
/// `init::labels::ensure_required_labels` inside a `tokio::Runtime`.
/// Keeping Phase 3 out of this orchestrator keeps `run_full` sync
/// and tracker-agnostic — the same reasoning that keeps
/// `application::reset::run_hard` sync while the CLI wraps it in a
/// runtime.
pub fn run_full<A>(
    repo_root: impl AsRef<Path>,
    upgrade: bool,
    non_interactive: bool,
    alive: &A,
    prompt: &mut dyn crate::application::port::init_prompt::InitPrompt,
) -> Result<FullInitOutcome, FullInitError>
where
    A: ProcessAlivePort + ?Sized,
{
    let repo_root = repo_root.as_ref();
    let phase1 = run(repo_root, upgrade, alive)?;
    let phase2 = configure::apply(repo_root, non_interactive, prompt)?;
    Ok(FullInitOutcome { phase1, phase2 })
}

/// Aggregated outcome of `run_full`. The CLI renderer pulls
/// `phase1` rows from this for the Phase 1 section and reads
/// `phase2` to emit the Phase 2 row(s) — including the TODO block
/// when `phase2` is `SkippedNonInteractive`.
#[derive(Debug, Clone)]
pub struct FullInitOutcome {
    pub phase1: InitOutcome,
    pub phase2: configure::ConfigureOutcome,
}

/// Error type covering both Phase 1 ([`InitError`]) and Phase 2
/// ([`configure::ConfigureError`]) failures so the CLI handler can
/// dispatch on a single result.
#[derive(Debug, thiserror::Error)]
pub enum FullInitError {
    #[error(transparent)]
    Phase1(#[from] InitError),
    #[error(transparent)]
    Phase2(#[from] configure::ConfigureError),
}

/// Materialise the bundled Claude Code skill files at
/// `.claude/commands/cupola/<skill>.md` and create the
/// `.cupola/settings/` directory with a pinned `.version` marker.
///
/// When `upgrade == false` (the default), existing files are left
/// untouched; only missing files are created. When `upgrade == true`,
/// every managed file whose on-disk contents differ from the embedded
/// bundle is rewritten — this is the surface `cupola doctor`'s
/// `cupola init --upgrade` hint advertises.
pub fn install_assets(
    repo_root: impl AsRef<Path>,
    upgrade: bool,
) -> Result<AssetReport, InitError> {
    let repo_root = repo_root.as_ref();

    // Walk the skills chain (`.claude` → `commands` → `cupola`) one
    // component at a time so a hostile checkout that pre-seeded any
    // intermediate as a symlink is rejected up front. Plain
    // `create_dir_all` would happily traverse such a symlink and write
    // skill bytes outside `repo_root`.
    let skills_relative = Path::new(assets::SKILLS_RELATIVE_DIR);
    let skills_dir = repo_root.join(skills_relative);
    create_dir_chain_no_symlinks(repo_root, skills_relative)?;
    let skills = install_bundled_files(repo_root, skills_relative, assets::SKILLS, upgrade)?;

    // Same hardening for `.cupola/settings`. `.cupola` itself was just
    // created above by `run`, but checking the chain again is cheap and
    // keeps the symlink-rejection contract local to this function
    // instead of relying on call-order invariants.
    let settings_relative = PathBuf::from(CUPOLA_DIR).join(assets::SETTINGS_SUBDIR);
    let settings_dir = repo_root.join(&settings_relative);
    let settings_status = create_dir_chain_no_symlinks(repo_root, &settings_relative)?;

    // The `.version` body is `BUNDLED_VERSION` written verbatim, with no
    // trailing newline. `cupola doctor` trims whitespace before
    // comparing, so an operator who hand-edits the file with a stray
    // newline still matches — but writing the bundled literal keeps a
    // freshly-init'd `.version` byte-for-byte minimal. On `--upgrade`,
    // any drift from `BUNDLED_VERSION` is rewritten so the operator
    // explicitly accepts the new bundle — this is the signal `cupola
    // doctor` consumes when deciding whether to surface the
    // `assets version` warning.
    let version_path = settings_dir.join(assets::VERSION_FILE);
    let version_status = create_or_upgrade_file(&version_path, assets::BUNDLED_VERSION, upgrade)?;

    // `.cupola/settings/rules/` and `.cupola/settings/templates/` are
    // both Cupola-managed per `docs/commands/init.md`'s `--upgrade`
    // table. We materialise each bundled file under the corresponding
    // subdir; `install_bundled_files` re-walks each file's parent
    // chain through the symlink-hardened walker so nested template
    // subdirs (`specs/`, `steering/`, `steering-custom/`) cannot be
    // pre-seeded as symlinks that escape `repo_root`.
    let rules_relative = settings_relative.join(assets::SETTINGS_RULES_SUBDIR);
    let rules_dir = repo_root.join(&rules_relative);
    create_dir_chain_no_symlinks(repo_root, &rules_relative)?;
    let rules = install_bundled_files(repo_root, &rules_relative, assets::SETTINGS_RULES, upgrade)?;

    let templates_relative = settings_relative.join(assets::SETTINGS_TEMPLATES_SUBDIR);
    let templates_dir = repo_root.join(&templates_relative);
    create_dir_chain_no_symlinks(repo_root, &templates_relative)?;
    let templates = install_bundled_files(
        repo_root,
        &templates_relative,
        assets::SETTINGS_TEMPLATES,
        upgrade,
    )?;

    Ok(AssetReport {
        skills_dir,
        skills,
        settings_dir,
        settings_status,
        version_path,
        version_status,
        rules_dir,
        rules,
        templates_dir,
        templates,
        bundled_version: assets::BUNDLED_VERSION,
    })
}

/// Materialise a list of bundled files under `base/parent_relative/`.
/// Each entry's `relative_path` is appended to `parent_relative` (so
/// nested template paths like `specs/design.md` resolve to
/// `base/parent_relative/specs/design.md`).
///
/// The per-file parent chain (every component below `base`) is walked
/// with [`create_dir_chain_no_symlinks`] before the write. For flat
/// asset sets (skills, rules) the immediate parent matches
/// `parent_relative` and the walk is a no-op revisit; for templates it
/// forces the nested subdirs (`specs/`, `steering/`,
/// `steering-custom/`) to be created via the symlink-hardened walker
/// instead of relying on `fs::create_dir_all`, which would happily
/// traverse a hostile symlink at an intermediate component and write
/// outside `base`.
fn install_bundled_files(
    base: &Path,
    parent_relative: &Path,
    files: &[assets::BundledFile],
    upgrade: bool,
) -> Result<Vec<BundledFileStatus>, InitError> {
    let mut out = Vec::with_capacity(files.len());
    for file in files {
        let file_relative = parent_relative.join(file.relative_path);
        // `parent_relative.join(...)` always produces a path with a
        // parent (at minimum, `parent_relative` itself). `unwrap_or` on
        // `parent_relative` is a defensive fallback for the impossible
        // empty-string case so this stays clippy-clean without an
        // `expect`.
        let parent_rel = file_relative.parent().unwrap_or(parent_relative);
        create_dir_chain_no_symlinks(base, parent_rel)?;
        let path = base.join(&file_relative);
        let status = create_or_upgrade_file(&path, file.contents, upgrade)?;
        out.push(BundledFileStatus { path, status });
    }
    Ok(out)
}

/// Walk up from `start` looking for the directory that contains `.git`.
///
/// `.git` may be a directory (normal repo) or a file (submodule / linked
/// worktree); both are valid entry points, so we only test for existence.
pub fn find_git_repo_root(start: impl AsRef<Path>) -> Option<PathBuf> {
    let start = start.as_ref();
    let mut current = Some(start);
    while let Some(dir) = current {
        if dir.join(".git").exists() {
            return Some(dir.to_path_buf());
        }
        current = dir.parent();
    }
    None
}

fn refuse_if_daemon_running<A>(cupola_dir: &Path, alive: &A) -> Result<(), InitError>
where
    A: ProcessAlivePort + ?Sized,
{
    let pid_path = cupola_dir.join(PID_FILE);
    match daemon_gate::is_daemon_running(&pid_path, alive) {
        Ok(None) => Ok(()),
        Ok(Some(pid)) => Err(InitError::DaemonRunning { pid_path, pid }),
        Err(source) => Err(InitError::PidFileInspect { source }),
    }
}

fn bootstrap_database(path: &Path) -> Result<(), InitError> {
    // The connection is intentionally dropped: init only needs the schema
    // applied; the daemon will reopen its own connection later.
    drop(sqlite::bootstrap(path)?);
    Ok(())
}

fn create_dir_all(path: &Path) -> Result<(), InitError> {
    fs::create_dir_all(path).map_err(|source| InitError::CreateDir {
        path: path.to_path_buf(),
        source,
    })
}

/// Like `fs::create_dir_all`, but walks `relative` one component at a
/// time, refusing to traverse any pre-existing symlink. Each component
/// is checked with `symlink_metadata` and either confirmed as a real
/// directory or created with `fs::create_dir`. A symlink (even one that
/// resolves to a directory) at any level is rejected as
/// [`InitError::UnexpectedKind`].
///
/// The caller passes `relative` as a `repo_root`-relative path so the
/// walk has a fixed starting point — `repo_root` itself is trusted (it
/// is the directory the operator is running `cupola init` against), but
/// every component beneath it could be operator-supplied.
///
/// Returns the [`ItemStatus`] of the *leaf* component so the caller can
/// thread "this directory was created by this run" vs. "already there"
/// into its `AssetReport` rows.
fn create_dir_chain_no_symlinks(base: &Path, relative: &Path) -> Result<ItemStatus, InitError> {
    let mut current = base.to_path_buf();
    let mut leaf_status = ItemStatus::Existed;
    for component in relative.components() {
        current.push(component);
        match fs::symlink_metadata(&current) {
            Ok(meta) if meta.is_dir() => {
                leaf_status = ItemStatus::Existed;
            }
            Ok(_) => {
                return Err(InitError::UnexpectedKind {
                    path: current,
                    expected: ArtifactKind::Directory,
                });
            }
            Err(err) if err.kind() == io::ErrorKind::NotFound => {
                fs::create_dir(&current).map_err(|source| InitError::CreateDir {
                    path: current.clone(),
                    source,
                })?;
                leaf_status = ItemStatus::Created;
            }
            Err(source) => {
                return Err(InitError::CreateDir {
                    path: current,
                    source,
                });
            }
        }
    }
    Ok(leaf_status)
}

fn create_dir_if_absent(path: &Path) -> Result<ItemStatus, InitError> {
    // `symlink_metadata` so that a symlink pointing to a regular file is
    // still rejected as the wrong kind, instead of being silently followed.
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_dir() => Ok(ItemStatus::Existed),
        Ok(_) => Err(InitError::UnexpectedKind {
            path: path.to_path_buf(),
            expected: ArtifactKind::Directory,
        }),
        Err(err) if err.kind() == io::ErrorKind::NotFound => {
            create_dir_all(path)?;
            Ok(ItemStatus::Created)
        }
        Err(source) => Err(InitError::CreateDir {
            path: path.to_path_buf(),
            source,
        }),
    }
}

fn create_file_if_absent(path: &Path, contents: &str) -> Result<ItemStatus, InitError> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_file() => Ok(ItemStatus::Existed),
        Ok(_) => Err(InitError::UnexpectedKind {
            path: path.to_path_buf(),
            expected: ArtifactKind::File,
        }),
        Err(err) if err.kind() == io::ErrorKind::NotFound => {
            if let Some(parent) = path.parent() {
                create_dir_all(parent)?;
            }
            fs::write(path, contents).map_err(|source| InitError::Write {
                path: path.to_path_buf(),
                source,
            })?;
            Ok(ItemStatus::Created)
        }
        Err(source) => Err(InitError::Stat {
            path: path.to_path_buf(),
            source,
        }),
    }
}

/// Same shape as [`create_file_if_absent`], but the `upgrade` flag lets
/// `cupola init --upgrade` rewrite a Cupola-managed file whose contents
/// have drifted from the embedded bundle.
///
/// Semantics, per the `--upgrade` row of `docs/commands/init.md`:
///
/// - File missing → write `contents`, return [`ItemStatus::Created`].
/// - File present with `read(path) == contents` → no write, return
///   [`ItemStatus::Existed`]. The byte-equal check guarantees that
///   re-running `--upgrade` against an already-current bundle does not
///   touch the file (no spurious mtime bumps, no churn in operator
///   tooling that watches for changes).
/// - File present with different contents and `upgrade == true` →
///   overwrite with `contents`, return [`ItemStatus::Upgraded`].
/// - File present with different contents and `upgrade == false` →
///   leave the user's edits in place, return [`ItemStatus::Existed`].
///   This is the first-run-only contract: a user who customised a
///   bundled skill must not have their edits clobbered by an idle
///   `cupola init`.
///
/// `symlink_metadata` is used (not `metadata`) so a symlink with a
/// regular-file target is still rejected as the wrong kind, matching
/// the symlink-hardening contract that the rest of `init` enforces.
fn create_or_upgrade_file(
    path: &Path,
    contents: &str,
    upgrade: bool,
) -> Result<ItemStatus, InitError> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_file() => {
            if !upgrade {
                return Ok(ItemStatus::Existed);
            }
            let existing = fs::read(path).map_err(|source| InitError::Read {
                path: path.to_path_buf(),
                source,
            })?;
            if existing == contents.as_bytes() {
                Ok(ItemStatus::Existed)
            } else {
                fs::write(path, contents).map_err(|source| InitError::Write {
                    path: path.to_path_buf(),
                    source,
                })?;
                Ok(ItemStatus::Upgraded)
            }
        }
        Ok(_) => Err(InitError::UnexpectedKind {
            path: path.to_path_buf(),
            expected: ArtifactKind::File,
        }),
        Err(err) if err.kind() == io::ErrorKind::NotFound => {
            if let Some(parent) = path.parent() {
                create_dir_all(parent)?;
            }
            fs::write(path, contents).map_err(|source| InitError::Write {
                path: path.to_path_buf(),
                source,
            })?;
            Ok(ItemStatus::Created)
        }
        Err(source) => Err(InitError::Stat {
            path: path.to_path_buf(),
            source,
        }),
    }
}

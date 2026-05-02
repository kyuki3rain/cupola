use std::fs;
use std::path::PathBuf;

use tempfile::TempDir;

use cupola::bootstrap::logger;

type TestResult = Result<(), Box<dyn std::error::Error>>;

#[test]
fn bootstrap_creates_daily_log_file_and_records_emitted_line() -> TestResult {
    let tmp = TempDir::new()?;
    let logs_dir = tmp.path().join(".cupola").join("logs");

    {
        let _guard = logger::bootstrap(&logs_dir, "info")?;
        tracing::info!("hello cupola");
    }

    assert!(
        logs_dir.is_dir(),
        "expected log directory at {}",
        logs_dir.display()
    );

    let log_files = daily_log_files(&logs_dir)?;
    assert_eq!(
        log_files.len(),
        1,
        "expected exactly one daily log file under {}, got {:?}",
        logs_dir.display(),
        log_files,
    );

    let contents = fs::read_to_string(&log_files[0])?;
    assert!(
        contents.contains("hello cupola"),
        "expected log file to contain the emitted message; got:\n{contents}",
    );
    assert!(
        contents.contains("INFO"),
        "expected log file to record the INFO level; got:\n{contents}",
    );

    Ok(())
}

fn daily_log_files(dir: &std::path::Path) -> std::io::Result<Vec<PathBuf>> {
    let mut entries: Vec<PathBuf> = fs::read_dir(dir)?
        .map(|entry| entry.map(|e| e.path()))
        .collect::<Result<Vec<_>, _>>()?
        .into_iter()
        .filter(|p| {
            p.file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name.starts_with("cupola."))
        })
        .collect();
    entries.sort();
    Ok(entries)
}

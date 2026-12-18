//! Helpers shared by unit tests.

use std::path::Path;

/// Write an executable script that the test is about to run.
///
/// Writing it from this process races every other test: a child another
/// test is forking holds a copy of our open write handle until it execs,
/// and running the file then fails with "Text file busy". A separate `cp`
/// writes the final file, so this process never has it open for writing.
pub fn write_executable(path: &Path, contents: &str) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let staged = path.with_extension("staged");
        std::fs::write(&staged, contents).unwrap();
        let status = std::process::Command::new("cp")
            .arg(&staged)
            .arg(path)
            .status()
            .unwrap();
        assert!(status.success(), "cp {} failed", staged.display());
        let _ = std::fs::remove_file(&staged);
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    #[cfg(not(unix))]
    std::fs::write(path, contents).unwrap();
}

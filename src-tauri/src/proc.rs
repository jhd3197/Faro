//! Child-process helpers. Faro is a GUI-subsystem app on Windows, so every
//! console program it spawns (`where`, `faro-cli`, `cmd`, …) would otherwise
//! get its own console window — a visible flash on each status check.

/// `CREATE_NO_WINDOW`: run a console child without allocating a window.
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Hide the console window a spawned console program would open on Windows.
/// No-op elsewhere.
pub(crate) trait NoConsoleWindow {
    fn no_console_window(&mut self) -> &mut Self;
}

impl NoConsoleWindow for std::process::Command {
    fn no_console_window(&mut self) -> &mut Self {
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            self.creation_flags(CREATE_NO_WINDOW);
        }
        self
    }
}

impl NoConsoleWindow for tokio::process::Command {
    fn no_console_window(&mut self) -> &mut Self {
        #[cfg(windows)]
        self.creation_flags(CREATE_NO_WINDOW);
        self
    }
}

/// Run `cmd` and collect its output like `Command::output`, but without the
/// "Entry Point Not Found" or missing-DLL popup Windows shows when a program
/// can't start. The program just exits with an error code instead.
///
/// Use it for programs Faro runs on its own, not for ones the user starts: a
/// child inherits the setting, and there the popup may be the only explanation.
pub(crate) fn output_without_error_popups(
    cmd: &mut std::process::Command,
) -> std::io::Result<std::process::Output> {
    use std::process::Stdio;
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    let quiet = QuietErrors::new();
    let child = cmd.spawn();
    #[cfg(windows)]
    drop(quiet);
    child?.wait_with_output()
}

/// Turns Windows' critical-error popups off until dropped. The setting is
/// process-wide and a child copies it when it is created, so hold this only
/// across the spawn. The lock keeps two holders from restoring out of order.
#[cfg(windows)]
struct QuietErrors {
    previous: u32,
    _lock: std::sync::MutexGuard<'static, ()>,
}

#[cfg(windows)]
impl QuietErrors {
    fn new() -> Self {
        use windows_sys::Win32::System::Diagnostics::Debug::{
            GetErrorMode, SetErrorMode, SEM_FAILCRITICALERRORS,
        };
        static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
        let lock = LOCK.lock().unwrap_or_else(|e| e.into_inner());
        // SAFETY: both calls only read or write this process's error-mode flags.
        let previous = unsafe { SetErrorMode(GetErrorMode() | SEM_FAILCRITICALERRORS) };
        Self { previous, _lock: lock }
    }
}

#[cfg(windows)]
impl Drop for QuietErrors {
    fn drop(&mut self) {
        // SAFETY: as in `new`.
        unsafe { windows_sys::Win32::System::Diagnostics::Debug::SetErrorMode(self.previous) };
    }
}

/// Open `url` in the user's default browser (the OS URL handler).
pub(crate) fn open_in_browser(url: &str) -> anyhow::Result<()> {
    use anyhow::Context;
    #[cfg(target_os = "windows")]
    let mut cmd = {
        let mut c = std::process::Command::new("rundll32");
        c.args(["url.dll,FileProtocolHandler", url]);
        c
    };
    #[cfg(target_os = "macos")]
    let mut cmd = {
        let mut c = std::process::Command::new("open");
        c.arg(url);
        c
    };
    #[cfg(all(unix, not(target_os = "macos")))]
    let mut cmd = {
        let mut c = std::process::Command::new("xdg-open");
        c.arg(url);
        c
    };
    cmd.no_console_window()
        .spawn()
        .context("open the system browser")?;
    Ok(())
}

#[cfg(all(test, windows))]
mod tests {
    use super::output_without_error_popups;
    use windows_sys::Win32::System::Diagnostics::Debug::{
        GetErrorMode, SetErrorMode, SEM_FAILCRITICALERRORS,
    };

    /// Not a check of its own: the test below runs it in a child process to see
    /// which error mode the child was given.
    #[test]
    #[ignore]
    fn print_error_mode() {
        println!("error-mode={}", unsafe { GetErrorMode() });
    }

    #[test]
    fn hides_error_popups_in_the_child_only() {
        // A shell such as Git Bash may have turned popups off already.
        let before = unsafe { SetErrorMode(0) };
        let mut cmd = std::process::Command::new(std::env::current_exe().unwrap());
        cmd.args(["--ignored", "--exact", "--nocapture", "proc::tests::print_error_mode"]);
        let out = output_without_error_popups(&mut cmd).unwrap();
        let after = unsafe { SetErrorMode(before) };

        let text = String::from_utf8_lossy(&out.stdout);
        let child: u32 = text
            .split("error-mode=")
            .nth(1)
            .and_then(|rest| rest.split_whitespace().next())
            .and_then(|mode| mode.parse().ok())
            .unwrap_or_else(|| panic!("no error mode in: {text}"));
        assert_ne!(child & SEM_FAILCRITICALERRORS, 0, "the child would show popups");
        assert_eq!(after & SEM_FAILCRITICALERRORS, 0, "Faro's own setting wasn't restored");
    }
}

fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    // faro_lib links tauri, and with it comctl32's TaskDialogIndirect, which
    // only exists in Common Controls v6. Without a manifest asking for v6,
    // Windows refuses to start the program (STATUS_ENTRYPOINT_NOT_FOUND). The
    // CLI ships as a single .exe, so the manifest has to be embedded in it.
    if std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc") {
        println!("cargo:rustc-link-arg=/MANIFEST:EMBED");
        println!(
            "cargo:rustc-link-arg=/MANIFESTDEPENDENCY:type='win32' \
             name='Microsoft.Windows.Common-Controls' version='6.0.0.0' \
             processorArchitecture='*' publicKeyToken='6595b64144ccf1df' language='*'"
        );
    }
    // Product name and version for the file's Properties dialog. SignPath only
    // signs files that carry them (.signpath/binaries.xml).
    #[cfg(windows)]
    if std::env::var("CARGO_CFG_WINDOWS").is_ok() {
        tauri_winres::WindowsResource::new()
            .set("ProductName", "Faro")
            .set("FileDescription", "Faro CLI")
            .set("CompanyName", "Juan Denis")
            .compile()
            .expect("could not embed the Windows version info");
    }
}

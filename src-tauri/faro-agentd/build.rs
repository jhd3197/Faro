fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    // Product name and version for the file's Properties dialog. SignPath only
    // signs files that carry them (.signpath/binaries.xml).
    #[cfg(windows)]
    if std::env::var("CARGO_CFG_WINDOWS").is_ok() {
        tauri_winres::WindowsResource::new()
            .set("ProductName", "Faro")
            .set("FileDescription", "Faro Agent")
            .set("CompanyName", "Juan Denis")
            .compile()
            .expect("could not embed the Windows version info");
    }
}

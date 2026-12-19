//! Real Tauri IPC on a hidden WebView2. No Faro startup, accounts or network.
//! cargo test -p faro --lib local_stamp_through_webview -- --ignored --nocapture

use super::*;
use std::time::Duration;

// Bind only the test file. The production commands additionally resolve a
// remote session from the full app state, which this local check never needs.
#[tauri::command]
async fn editor_read(file: tauri::State<'_, String>) -> Result<EditorFile, FaroError> {
    read(None, &file).await
}

#[tauri::command]
async fn editor_write(
    file: tauri::State<'_, String>,
    expected: FileStamp,
    text: String,
) -> Result<Option<FileStamp>, FaroError> {
    write(None, &file, text, Some(expected), false).await
}

#[tauri::command]
fn external_change(file: tauri::State<'_, String>) -> Result<(), String> {
    std::fs::write(file.inner(), "edit").map_err(|e| e.to_string())?;
    // Make the same-size external edit distinct even on coarse file clocks.
    std::fs::File::options()
        .write(true)
        .open(file.inner())
        .and_then(|f| f.set_modified(UNIX_EPOCH + Duration::from_secs(1_600_000_000)))
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn finish(app: tauri::AppHandle, result: String) {
    println!("WebView2 editor IPC: {result}");
    app.exit(i32::from(result != "ok"));
}

#[test]
#[ignore = "requires WebView2 on a Windows desktop"]
fn local_stamp_through_webview() {
    let scratch = Scratch::new().unwrap();
    let file = scratch.file();
    std::fs::write(&file, "open").unwrap();
    std::fs::File::options()
        .write(true)
        .open(&file)
        .unwrap()
        .set_modified(UNIX_EPOCH + Duration::from_nanos(1_796_593_535_701_656_400))
        .unwrap();
    let profile = scratch.0.join("webview");
    let mut context = tauri::generate_context!();
    context.config_mut().identifier = "com.juandenis.faro.editor-test".into();
    let app = tauri::Builder::default()
        .any_thread()
        .manage(file.to_string_lossy().into_owned())
        .invoke_handler(tauri::generate_handler![editor_read, editor_write, external_change, finish])
        .setup(move |app| {
            tauri::WebviewWindowBuilder::new(app, "editor-test", tauri::WebviewUrl::default())
                .visible(false).focused(false).skip_taskbar(true)
                .incognito(true).data_directory(profile)
                .on_web_resource_request(|_, response| {
                    *response.body_mut() = std::borrow::Cow::Borrowed(b"<!doctype html><title>IPC</title>");
                })
                .initialization_script(r#"
                    window.addEventListener('DOMContentLoaded', async () => {
                      const { invoke } = window.__TAURI_INTERNALS__;
                      try {
                        const { stamp } = await invoke('editor_read');
                        if (stamp.modified !== '1796593535701656400') throw Error(JSON.stringify(stamp));
                        const saved = await invoke('editor_write', { expected: stamp, text: 'mine' });
                        if ((await invoke('editor_read')).text !== 'mine') throw Error('Save failed');
                        await invoke('external_change');
                        const err = await invoke('editor_write', { expected: saved, text: 'more' })
                          .then(() => null, e => e);
                        if (err?.kind !== 'conflict') throw Error(JSON.stringify(err));
                        await invoke('finish', { result: 'ok' });
                      } catch (e) {
                        await invoke('finish', { result: JSON.stringify(e) + String(e) });
                      }
                    }, { once: true });
                "#)
                .build()?;
            let handle = app.handle().clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_secs(30));
                handle.exit(2);
            });
            Ok(())
        })
        .build(context).unwrap();
    assert_eq!(app.run_return(|_, _| {}), 0);
    assert_eq!(std::fs::read_to_string(file).unwrap(), "edit");
}

use serde::Serialize;

#[derive(Serialize)]
struct DesktopHealth {
    status: &'static str,
    app: &'static str,
    version: &'static str,
    platform: &'static str,
}

#[tauri::command]
fn desktop_health() -> DesktopHealth {
    DesktopHealth {
        status: "ok",
        app: "DukaanMitra OS",
        version: env!("CARGO_PKG_VERSION"),
        platform: std::env::consts::OS,
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .invoke_handler(tauri::generate_handler![desktop_health])
        .run(tauri::generate_context!())
        .expect("error while running DukaanMitra OS desktop application");
}

//! Allr Workspace — isolated Tauri v2 entrypoint (macOS, Windows, Linux, iOS, Android).
//!
//! Keeps ONLY the verified, Hermes-decoupled Rust modules:
//! - `transport`: CORS-free HTTP + WS with raw binary IPC + URL redaction
//! - `secrets`: single-keychain AES-GCM vault + OS biometric/unlock gate
//! - `oauth` + `webview_cookies` + `allr_work`: RFC 8252 PKCE + Allr Work 2-hop SSO
//! - `media` + `files`: streaming gateway file & folder-archive downloads + `hermes-media://`
//! - `offload`: native client-side OOXML/CSV compute offload

mod allr_work;
mod files;
mod media;
mod oauth;
mod offload;
mod secrets;
mod transport;
mod webview_cookies;

use allr_work::{
    allr_work_clear_session, allr_work_config, allr_work_sign_in, allr_work_take_outcome,
    AllrWorkState,
};
use files::{cancel_download, download_file, download_folder, DownloadState};
use media::{media_set_target, MediaState, MEDIA_SCHEME};
use oauth::{oauth_login, oauth_logout, oauth_status};
use offload::{
    offload_capabilities, offload_create_deck, offload_create_document, offload_create_workbook,
    offload_inspect_ooxml, offload_summarize_csv,
};
use secrets::{
    secrets_clear, secrets_delete, secrets_get, secrets_lock, secrets_set, secrets_status,
    secrets_unlock,
};
use transport::{
    cookies_clear, cookies_export, cookies_import, http_request, ws_close, ws_open, ws_send,
    TransportState,
};

fn defocus_ends_the_lease(window_label: &str) -> bool {
    window_label != oauth::OAUTH_WINDOW_LABEL
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(target_os = "android")]
    android_logger::init_once(
        android_logger::Config::default()
            .with_max_level(log::LevelFilter::Info)
            .with_tag("allr"),
    );

    #[cfg(target_os = "ios")]
    let _ = oslog::OsLogger::new("work.allr.app")
        .level_filter(log::LevelFilter::Info)
        .init();

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    let _ = env_logger::Builder::from_env(env_logger::Env::default().default_filter_or("info"))
        .try_init();

    let _ = rustls::crypto::ring::default_provider().install_default();

    tauri::Builder::default()
        .plugin(tauri_plugin_os::init())
        .plugin(tauri_plugin_cookie_store::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_haptics::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .manage(TransportState::new())
        .manage(AllrWorkState::default())
        .manage(MediaState::default())
        .manage(DownloadState::default())
        .register_asynchronous_uri_scheme_protocol(MEDIA_SCHEME, media::handle)
        .setup(|app| {
            use tauri::Manager;
            match app.path().app_data_dir() {
                Ok(dir) => secrets::store::configure(dir),
                Err(e) => log::error!("[secrets] no app data directory: {e}"),
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            http_request,
            ws_open,
            ws_send,
            ws_close,
            cookies_export,
            cookies_import,
            cookies_clear,
            secrets_get,
            secrets_set,
            secrets_delete,
            secrets_clear,
            secrets_status,
            secrets_unlock,
            secrets_lock,
            oauth_login,
            oauth_logout,
            oauth_status,
            allr_work_config,
            allr_work_sign_in,
            allr_work_take_outcome,
            allr_work_clear_session,
            media_set_target,
            download_file,
            download_folder,
            cancel_download,
            offload_capabilities,
            offload_inspect_ooxml,
            offload_create_deck,
            offload_create_document,
            offload_create_workbook,
            offload_summarize_csv,
        ])
        .build(tauri::generate_context!())
        .expect("error while building Allr Workspace")
        .run(|app_handle, event| {
            match &event {
                tauri::RunEvent::WindowEvent {
                    label,
                    event: tauri::WindowEvent::Focused(false),
                    ..
                } if defocus_ends_the_lease(label) => secrets::gate::lock(),
                tauri::RunEvent::ExitRequested { .. } => secrets::gate::lock(),
                _ => {}
            }
            if let tauri::RunEvent::WindowEvent {
                label,
                event: tauri::WindowEvent::Destroyed,
                ..
            } = &event
            {
                transport::reap_window_sockets(app_handle, label);
            }
        });
}

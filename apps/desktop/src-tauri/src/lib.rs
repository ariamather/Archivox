mod credentials;
mod files;
mod library;
mod provider;
mod provider_catalog;
mod provider_schema;
mod relay;

use tauri::Manager;

pub fn run() {
    let context = tauri::generate_context!();
    #[cfg(target_os = "macos")]
    let context = {
        use sha2::{Digest, Sha256};
        use tauri::utils::config::BackgroundThrottlingPolicy;
        let mut context = context;
        let data_store_identifier = std::env::var_os("VOXEL_STUDIO_DATA_DIR").map(|data| {
            // Keep WebKit settings, cached exports and resources with the isolated
            // SQLite library when testing on macOS 14 or later.
            let digest = Sha256::digest(data.as_encoded_bytes());
            let mut identifier = [0; 16];
            identifier.copy_from_slice(&digest[..16]);
            identifier
        });
        for window in &mut context.config_mut().app.windows {
            if let Some(identifier) = data_store_identifier {
                window.data_store_identifier = Some(identifier);
            }
            if window.label == "main" {
                window.background_throttling = Some(BackgroundThrottlingPolicy::Disabled);
            }
        }
        context
    };
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let data = match std::env::var_os("VOXEL_STUDIO_DATA_DIR") {
                Some(value) => {
                    let path = std::path::PathBuf::from(value);
                    if !path.is_absolute() {
                        return Err(std::io::Error::new(
                            std::io::ErrorKind::InvalidInput,
                            "VOXEL_STUDIO_DATA_DIR must be an absolute path",
                        )
                        .into());
                    }
                    path
                }
                None => app.path().app_local_data_dir()?,
            };
            std::fs::create_dir_all(&data)?;
            let library = library::Library::open_app_data(&data)?;
            app.manage(library);
            app.manage(provider::Provider::default());
            app.manage(relay::RelayStarter::default());
            app.manage(files::StartupResources::from_args(
                std::env::args_os().skip(1),
            ));
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            library::library_get,
            library::library_list,
            library::library_commit,
            library::library_save_workflow_view,
            library::guidance::library_guidance,
            files::voxel_open_file,
            files::voxel_next_startup_resource,
            files::voxel_save_file,
            provider::provider_credential_status,
            provider::provider_credential_set,
            provider::provider_credential_delete,
            provider::provider_prepare,
            provider::provider_propose,
            provider::provider_cancel,
            relay::relay_start,
        ])
        .build(context)
        .expect("failed to start Archivox")
        .run(|app, event| {
            if matches!(event, tauri::RunEvent::Exit) {
                app.state::<relay::RelayStarter>().shutdown();
            }
        });
}

async fn blocking<T, F>(operation: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, String> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(operation)
        .await
        .map_err(|_| "Windows 原生任务中断。请重试。".to_owned())?
}

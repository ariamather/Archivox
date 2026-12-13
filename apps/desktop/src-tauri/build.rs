use std::{env, fs, io, path::PathBuf};
use tauri_utils::acl::build::autogenerate_command_permissions;

const STUDIO_COMMANDS: &[&str] = &[
    "library_get",
    "library_list",
    "library_commit",
    "library_save_workflow_view",
    "library_guidance",
    "voxel_open_file",
    "voxel_next_startup_resource",
    "voxel_save_file",
    "provider_credential_status",
    "provider_credential_set",
    "provider_credential_delete",
    "provider_prepare",
    "provider_propose",
    "provider_cancel",
    "relay_start",
];


fn main() {
    // Tauri's default generator reads back every file in its shared permissions
    // directory. Use this build's OUT_DIR so an ON build cannot leave OFF ACL entries.
    let permissions = PathBuf::from(env::var_os("OUT_DIR").unwrap()).join("generated-permissions");
    match fs::remove_dir_all(&permissions) {
        Ok(()) => (),
        Err(error) if error.kind() == io::ErrorKind::NotFound => (),
        Err(error) => panic!("failed to replace generated app permissions: {error}"),
    }
    autogenerate_command_permissions(&permissions, STUDIO_COMMANDS, "", false);

    let permissions_pattern = permissions.join("*.toml").to_string_lossy().into_owned();
    let manifest =
        tauri_build::AppManifest::new().permissions_path_pattern(permissions_pattern.leak());
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(manifest))
        .expect("failed to prepare the Archivox desktop host");
}

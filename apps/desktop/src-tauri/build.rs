const STUDIO_COMMANDS: &[&str] = &[
    "library_get",
    "library_list",
    "library_commit",
    "library_records",
    "library_save_workflow_view",
    "library_guidance",
    "voxel_open_file",
    "voxel_next_startup_resource",
    "voxel_save_file",
    "voxel_world_directory",
    "voxel_project_stream",
    "provider_credential_status",
    "provider_credential_set",
    "provider_credential_delete",
    "provider_prepare",
    "provider_propose",
    "provider_cancel",
    "relay_start",
];

fn main() {
    let manifest = tauri_build::AppManifest::new().commands(STUDIO_COMMANDS);
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(manifest))
        .expect("failed to prepare the Archivox desktop host");
}

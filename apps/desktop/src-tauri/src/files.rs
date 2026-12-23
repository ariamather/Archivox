use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::ffi::OsString;
use std::fs::File;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::Window;
use tauri::Manager;
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};
use tempfile::NamedTempFile;

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum FileKind {
    Litematic,
    Blueprint,
    Nbt,
    Schematic,
    Json,
    Mcfunction,
    Mcstructure,
    Mcpack,
    Png,
    Mp4,
    Csv,
    Zip,
    Schem,
    Voxelproj,
    Voxelsite,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum OpenKind {
    Schem,
    Voxelproj,
    Either,
}

#[derive(Serialize)]
pub(crate) struct OpenFile {
    name: String,
    base64: String,
}

pub(crate) struct StartupResources(Mutex<VecDeque<PathBuf>>);

impl StartupResources {
    pub(crate) fn from_args(mut args: impl Iterator<Item = OsString>) -> Self {
        let mut paths = VecDeque::new();
        while let Some(arg) = args.next() {
            if arg == "--import-resource" {
                paths.push_back(PathBuf::from(args.next().unwrap_or_default()));
            }
        }
        Self(Mutex::new(paths))
    }

    pub(crate) fn take(&self) -> Result<Option<PathBuf>, String> {
        Ok(self.0.lock().map_err(|_| "无法读取启动参数。")?.pop_front())
    }
}

pub(crate) const RESOURCE_ARCHIVE_BYTES: usize = 128 * 1024 * 1024;

pub(crate) fn read_resource_archive(path: &Path) -> Result<(String, Vec<u8>), String> {
    let extension = path.extension().and_then(|s| s.to_str()).unwrap_or("");
    if !["jar", "zip"].iter().any(|ext| extension.eq_ignore_ascii_case(ext)) {
        return Err("请选择 JAR 或 ZIP 材质资源。".into());
    }
    let name = path.file_name().unwrap_or_default().to_string_lossy().into_owned();
    let bytes = read_limited_file(path, RESOURCE_ARCHIVE_BYTES as u64, || format!("{name} 超过 128 MiB。"))?;
    Ok((name, bytes))
}

pub(crate) fn pick_resource_archives(window: &Window) -> Result<Vec<PathBuf>, String> {
    let paths = window.dialog().file().set_parent(window).set_title("导入 JAR 或资源包")
        .add_filter("材质资源", &["jar", "zip"]).blocking_pick_files().unwrap_or_default();
    paths.into_iter().map(|path| path.into_path().map_err(|_| "无法打开所选材质资源。".into())).collect()
}

// The workbench can consume only the files the user supplied to this launch.
#[tauri::command]
pub(crate) async fn voxel_next_startup_resource(
    pending: tauri::State<'_, StartupResources>,
) -> Result<Option<OpenFile>, String> {
    let path = pending.take()?;
    let Some(path) = path else { return Ok(None) };
    super::blocking(move || {
        let (name, bytes) = read_resource_archive(&path)?;
        Ok(Some(OpenFile { name, base64: STANDARD.encode(bytes) }))
    }).await
}

impl FileKind {
    pub(crate) fn blueprint(name: &str) -> Result<Self, String> {
        [Self::Schem, Self::Litematic, Self::Nbt, Self::Blueprint, Self::Mcpack,
            Self::Mcstructure, Self::Mcfunction, Self::Json]
            .into_iter().find(|kind| kind.matches(Path::new(name))).ok_or("不支持的蓝图导出格式。".into())
    }

    pub(crate) fn extension(self) -> &'static str {
        match self {
            Self::Litematic => "litematic",
            Self::Blueprint => "blueprint",
            Self::Nbt => "nbt",
            Self::Schematic => "schematic",
            Self::Json => "json",
            Self::Mcfunction => "mcfunction",
            Self::Mcstructure => "mcstructure",
            Self::Mcpack => "mcpack",
            Self::Png => "png",
            Self::Mp4 => "mp4",
            Self::Csv => "csv",
            Self::Zip => "zip",
            Self::Schem => "schem",
            Self::Voxelproj => "voxelproj",
            Self::Voxelsite => "voxelsite",
        }
    }

    fn title(self) -> &'static str {
        match self {
            Self::Litematic => "Litematica 蓝图",
            Self::Blueprint => "Structurize 装饰蓝图",
            Self::Nbt => "Java 结构",
            Self::Schematic => "MCEdit 蓝图",
            Self::Json => "genMC 建筑",
            Self::Mcfunction => "Java 函数",
            Self::Mcstructure => "基岩版结构",
            Self::Mcpack => "基岩版行为包",
            Self::Png => "PNG 图像",
            Self::Mp4 => "MP4 导览",
            Self::Csv => "材料清单",
            Self::Zip => "Java 1.20.1 平地世界",
            Self::Schem => "Sponge v3 蓝图",
            Self::Voxelproj => "Archivox 工程包",
            Self::Voxelsite => "Archivox 总装工作区",
        }
    }

    fn byte_limit(self) -> usize {
        match self {
            Self::Voxelproj | Self::Mp4 | Self::Zip => 128 * 1024 * 1024,
            _ => 32 * 1024 * 1024,
        }
    }

    fn size_error(self) -> String {
        format!(
            "请选择 {} MiB 以内的 .{} 文件。",
            self.byte_limit() / (1024 * 1024),
            self.extension()
        )
    }

    fn matches(self, path: &Path) -> bool {
        path.extension()
            .and_then(|part| part.to_str())
            .is_some_and(|extension| extension.eq_ignore_ascii_case(self.extension()))
    }
}

#[tauri::command]
pub(crate) async fn voxel_open_file(
    window: Window,
    kind: OpenKind,
) -> Result<Option<OpenFile>, String> {
    super::blocking(move || {
        let (formats, filter): (&[FileKind], &str) = match kind {
            OpenKind::Schem => (&[FileKind::Schem], FileKind::Schem.title()),
            OpenKind::Voxelproj => (&[FileKind::Voxelproj], FileKind::Voxelproj.title()),
            OpenKind::Either => (&[FileKind::Schem, FileKind::Voxelproj, FileKind::Litematic, FileKind::Nbt, FileKind::Schematic, FileKind::Json], "蓝图和工程包"),
        };
        let extensions: Vec<_> = formats.iter().copied().map(FileKind::extension).collect();
        let Some(path) = window
            .dialog()
            .file()
            .set_parent(&window)
            .set_title("导入蓝图或工程包")
            .add_filter(filter, &extensions)
            .blocking_pick_file()
        else {
            return Ok(None);
        };
        let path = path
            .into_path()
            .map_err(|error| format!("无法打开所选文件。{error}"))?;
        let file_kind = formats
            .iter()
            .copied()
            .find(|kind| kind.matches(&path))
            .ok_or("请选择受支持的建筑蓝图或工程包。")?;
        let name = path
            .file_name()
            .ok_or("无法读取所选文件的名称。")?
            .to_string_lossy()
            .into_owned();
        let bytes = read_file(&path, file_kind)?;
        Ok(Some(OpenFile {
            name,
            base64: STANDARD.encode(bytes),
        }))
    })
    .await
}

#[tauri::command]
pub(crate) async fn voxel_save_file(
    window: Window,
    kind: FileKind,
    suggested_name: String,
    base64: String,
    agent_event: Option<String>,
) -> Result<bool, String> {
    super::blocking(move || {
        if base64.len() > 4 * kind.byte_limit().div_ceil(3) {
            return Err(kind.size_error());
        }
        let agent = agent_event.map(|event| super::library::begin_agent_file_effect(window.app_handle(), window.label(),
            event, kind.extension(), None)).transpose()?;
        let Some(path) = window
            .dialog()
            .file()
            .set_parent(&window)
            .set_title("另存蓝图或工程包")
            .set_file_name(suggested_file_name(&suggested_name, kind))
            .add_filter(kind.title(), &[kind.extension()])
            .blocking_save_file()
        else {
            if let Some(agent) = agent { agent.declined(); }
            return Ok(false);
        };
        let path = path
            .into_path()
            .map_err(|error| format!("无法保存到所选位置。{error}"))?;
        let (path, allow_overwrite) = save_destination(path, kind)?;
        let bytes = STANDARD.decode(base64).map_err(|_| "导出文件的字节编码无效。")?;
        if bytes.len() > kind.byte_limit() {
            return Err(kind.size_error());
        }
        write_file(&path, &bytes, allow_overwrite, agent.as_ref())?;
        if let Some(agent) = agent { agent.committed(); }
        Ok(true)
    })
    .await
}

pub(crate) fn pick_project_stream_source(window: &Window) -> Result<Option<PathBuf>, String> {
    let kind = FileKind::Voxelproj;
    let Some(path) = window
        .dialog()
        .file()
        .set_parent(window)
        .set_title("打开工程包")
        .add_filter(kind.title(), &[kind.extension()])
        .blocking_pick_file()
    else {
        return Ok(None);
    };
    let path = path.into_path().map_err(|_| "无法打开所选工程包。")?;
    if !kind.matches(&path) {
        return Err("请选择 .voxelproj 工程包。".into());
    }
    Ok(Some(path))
}

pub(crate) fn pick_blueprint_stream_source(window: &Window) -> Result<Option<(PathBuf, &'static str)>, String> {
    let formats = [FileKind::Schem, FileKind::Litematic, FileKind::Nbt, FileKind::Schematic, FileKind::Json];
    let extensions: Vec<_> = formats.iter().map(|kind| kind.extension()).collect();
    let Some(path) = window.dialog().file().set_parent(window).set_title("导入蓝图")
        .add_filter("建筑蓝图", &extensions).blocking_pick_file() else { return Ok(None); };
    let path = path.into_path().map_err(|_| "无法打开所选蓝图。")?;
    let kind = formats.into_iter().find(|kind| kind.matches(&path)).ok_or("请选择受支持的建筑蓝图。")?;
    Ok(Some((path, kind.extension())))
}

pub(crate) fn pick_project_stream_destination(
    window: &Window,
    suggested_name: &str,
    current_only: bool,
    kind: FileKind,
) -> Result<Option<(PathBuf, bool)>, String> {
    let title = match kind {
        FileKind::Voxelproj if current_only => "将当前版本另存为新工程包",
        FileKind::Voxelproj => "另存完整工程包",
        FileKind::Voxelsite => "另存总装工作区",
        _ => "另存蓝图",
    };
    let Some(path) = window
        .dialog()
        .file()
        .set_parent(window)
        .set_title(title)
        .set_file_name(suggested_file_name(suggested_name, kind))
        .add_filter(kind.title(), &[kind.extension()])
        .blocking_save_file()
    else {
        return Ok(None);
    };
    let path = path.into_path().map_err(|_| "无法使用所选保存位置。")?;
    let (path, explicit_extension) = save_destination(path, kind)?;
    Ok(Some((path, explicit_extension && !current_only)))
}

pub(crate) fn confirm_project_stream_overwrite(window: &Window, name: &str) -> bool {
    // The save picker returns only a path. Bind confirmation to the file observed
    // after selection, in case the destination appeared while the picker closed.
    window
        .dialog()
        .message(format!("确认替换现有的文件“{name}”？"))
        .parent(window)
        .buttons(MessageDialogButtons::YesNo)
        .blocking_show()
}

fn suggested_file_name(name: &str, kind: FileKind) -> String {
    let stem = if kind.matches(Path::new(name)) {
        &name[..name.len() - kind.extension().len() - 1]
    } else {
        name
    };
    let clean: String = stem
        .chars()
        .take(100)
        .map(|character| {
            if character.is_control() || "<>:\"/\\|?*".contains(character) {
                '_'
            } else {
                character
            }
        })
        .collect();
    let clean = clean.trim_matches(|character: char| character.is_whitespace() || character == '.');
    let clean = if clean.is_empty() { "Archivox" } else { clean };
    format!("{clean}.{}", kind.extension())
}

fn save_destination(path: PathBuf, kind: FileKind) -> Result<(PathBuf, bool), String> {
    if kind.matches(&path) {
        return Ok((path, true));
    }
    if path.extension().is_none() {
        // The dialog did not confirm replacing the different path with an added extension.
        return Ok((path.with_extension(kind.extension()), false));
    }
    Err(format!("请将文件名的扩展名改为 .{}。", kind.extension()))
}

fn read_file(path: &Path, kind: FileKind) -> Result<Vec<u8>, String> {
    read_limited_file(path, kind.byte_limit() as u64, || kind.size_error())
}

fn read_limited_file(path: &Path, limit: u64, size_error: impl Fn() -> String) -> Result<Vec<u8>, String> {
    let file = File::open(path).map_err(read_error)?;
    let metadata = file.metadata().map_err(read_error)?;
    if !metadata.is_file() {
        return Err("请选择磁盘上的普通文件。".into());
    }
    if metadata.len() > limit {
        return Err(size_error());
    }
    let mut bytes = Vec::with_capacity(metadata.len() as usize);
    file.take(limit + 1).read_to_end(&mut bytes).map_err(read_error)?;
    if bytes.len() as u64 > limit {
        return Err(size_error());
    }
    Ok(bytes)
}

fn write_file(path: &Path, bytes: &[u8], allow_overwrite: bool, agent: Option<&super::library::AgentFileEffect>) -> Result<(), String> {
    let parent = path.parent().ok_or("无法找到导出目录。")?;
    let mut temporary = NamedTempFile::new_in(parent).map_err(write_error)?;
    temporary.write_all(bytes).map_err(write_error)?;
    temporary.as_file().sync_all().map_err(write_error)?;
    if let Some(agent) = agent { agent.recheck()?; }
    let result = if allow_overwrite {
        temporary.persist(path)
    } else {
        temporary.persist_noclobber(path)
    };
    match result {
        Ok(_) => Ok(()),
        Err(error) if !allow_overwrite && error.error.kind() == std::io::ErrorKind::AlreadyExists => {
            Err("导出文件已存在。请指定完整文件名并确认覆盖，或改用其他文件名。".into())
        }
        Err(error) => Err(write_error(error.error)),
    }
}

fn read_error(error: std::io::Error) -> String {
    format!("无法读取所选文件。{error}")
}

fn write_error(error: std::io::Error) -> String {
    format!("无法写入导出文件。{error}")
}


use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde::Deserialize;
use serde_json::{json, Value};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tauri::{State, Webview, Window};
use tauri_plugin_dialog::DialogExt;
use tempfile::TempDir;

const PART_BYTES: usize = 1024 * 1024;
const MAX_FILE_BYTES: u64 = (2 + 1024 * 255) * 4096;
const STALE: &str = "新世界导出已关闭。";

type Result<T> = std::result::Result<T, String>;

#[derive(Clone, Default)]
pub(crate) struct WorldDirectories(Arc<Mutex<DirectoryState>>);

#[derive(Default)]
struct DirectoryState {
    handle: u64,
    job: Option<WorldDirectory>,
}

struct WorldDirectory {
    file: Option<File>,
    stage: TempDir,
    destination: PathBuf,
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "kebab-case", deny_unknown_fields)]
pub(crate) enum Request {
    Select { name: String },
    OpenFile { handle: u64, path: String },
    Write { handle: u64, offset: u64, base64: String },
    CloseFile { handle: u64 },
    Publish { handle: u64 },
    Abort { handle: u64 },
}

fn io_error(error: io::Error) -> String {
    if error.kind() == io::ErrorKind::AlreadyExists {
        return "同名目录或文件已存在，请选择新的世界目录。".into();
    }
    error.to_string()
}

fn check_name(name: &str) -> Result<()> {
    let stem = name.split('.').next().unwrap_or_default().to_ascii_uppercase();
    let reserved = ["CON", "PRN", "AUX", "NUL"].contains(&stem.as_str())
        || stem.strip_prefix("COM").or_else(|| stem.strip_prefix("LPT"))
            .is_some_and(|suffix| ["1","2","3","4","5","6","7","8","9","¹","²","³"].contains(&suffix));
    if name.trim().is_empty() || name.len() > 240 || name.ends_with('.') || name.ends_with(' ')
        || name.contains(|ch: char| ch.is_control() || "<>:\"/\\|?*".contains(ch)) || reserved
    {
        return Err("世界名称必须是有效的新目录名称。".into());
    }
    Ok(())
}

fn check_file(path: &str) -> Result<()> {
    if ["level.dat", "index.json", "requiredMods.json", "voxelstudio/origin.json", "voxelstudio/receipt.json"].contains(&path) {
        return Ok(());
    }
    let coords = path.strip_prefix("region/r.").and_then(|name| name.strip_suffix(".mca"))
        .and_then(|name| name.split_once('.'));
    if coords.is_some_and(|(x, z)| [x, z].iter().all(|coord| coord.parse::<i32>().is_ok_and(|n| n.to_string() == *coord))) {
        return Ok(());
    }
    Err("无效的新世界文件。".into())
}

fn require_absent(path: &Path) -> io::Result<()> {
    match fs::symlink_metadata(path) {
        Ok(_) => Err(io::ErrorKind::AlreadyExists.into()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error),
    }
}

impl WorldDirectory {
    fn open_file(&mut self, path: &str) -> Result<()> {
        check_file(path)?;
        if self.file.is_some() { return Err("请先关闭当前世界文件。".into()); }
        let path = self.stage.path().join(path);
        fs::create_dir_all(path.parent().unwrap()).map_err(io_error)?;
        self.file = Some(OpenOptions::new().create_new(true).write(true).open(path).map_err(io_error)?);
        Ok(())
    }

    fn write(&mut self, offset: u64, base64: &str) -> Result<()> {
        if base64.len() > PART_BYTES.div_ceil(3) * 4 { return Err("世界文件分段过大。".into()); }
        let bytes = STANDARD.decode(base64).map_err(|error| error.to_string())?;
        if bytes.len() > PART_BYTES || offset.saturating_add(bytes.len() as u64) > MAX_FILE_BYTES {
            return Err("世界文件分段超出范围。".into());
        }
        let file = self.file.as_mut().ok_or(STALE)?;
        file.seek(SeekFrom::Start(offset)).map_err(io_error)?;
        file.write_all(&bytes).map_err(io_error)
    }

    fn close_file(&mut self) -> Result<()> {
        self.file.take().ok_or(STALE)?.sync_all().map_err(io_error)
    }

    fn publish(&self) -> Result<()> {
        if self.file.is_some() || !self.stage.path().join("voxelstudio/receipt.json").is_file() {
            return Err("世界导出尚未完成。".into());
        }
        if cfg!(windows) {
            require_absent(&self.destination).map_err(io_error)?;
            return fs::rename(self.stage.path(), &self.destination).map_err(io_error);
        }
        // Reserve the name exclusively before POSIX rename, which can replace an empty directory.
        fs::create_dir(&self.destination).map_err(io_error)?;
        if let Err(error) = fs::rename(self.stage.path(), &self.destination) {
            let result = io_error(error);
            return match fs::remove_dir(&self.destination) {
                Ok(()) => Err(result),
                Err(cleanup) => Err(format!("{result}\n{}", io_error(cleanup))),
            };
        }
        Ok(())
    }
}

impl WorldDirectories {
    pub(crate) fn reset(&self) {
        if let Ok(mut state) = self.0.lock() {
            state.handle += 1;
            state.job = None;
        }
    }

    fn select(&self, window: &Window, name: &str) -> Result<Value> {
        check_name(name)?;
        let handle = {
            let mut state = self.0.lock().map_err(|_| STALE)?;
            if state.job.is_some() { return Err("已有新世界正在导出。".into()); }
            state.handle += 1;
            state.handle
        };
        let Some(parent) = window.dialog().file().set_parent(window).set_title("选择新世界的父目录").blocking_pick_folder()
        else { return Ok(Value::Null); };
        let parent = parent.into_path().map_err(|_| "无法打开所选目录。")?;
        let destination = parent.join(name);
        require_absent(&destination).map_err(io_error)?;
        let mut state = self.0.lock().map_err(|_| STALE)?;
        if state.handle != handle { return Err(STALE.into()); }
        let stage = tempfile::Builder::new().prefix(".archivox-world-").tempdir_in(parent).map_err(io_error)?;
        state.job = Some(WorldDirectory { file: None, stage, destination });
        Ok(json!({ "handle": handle, "name": name }))
    }

    fn transfer(&self, handle: u64, operation: impl FnOnce(&mut WorldDirectory) -> Result<()>) -> Result<Value> {
        let mut state = self.0.lock().map_err(|_| STALE)?;
        if handle != state.handle { return Err(STALE.into()); }
        operation(state.job.as_mut().ok_or(STALE)?)?;
        Ok(Value::Null)
    }

    fn finish(&self, handle: u64, publish: bool) -> Result<Value> {
        let mut state = self.0.lock().map_err(|_| STALE)?;
        if handle == state.handle {
            if publish { state.job.as_ref().ok_or(STALE)?.publish()?; }
            state.job = None;
        } else if publish {
            return Err(STALE.into());
        }
        Ok(Value::Null)
    }
}

#[tauri::command]
pub(crate) async fn voxel_world_directory(webview: Webview, streams: State<'_, WorldDirectories>, request: Request) -> Result<Value> {
    let window = webview.window();
    if window.label() != "main" || webview.label() != "main" { return Err(STALE.into()); }
    let streams = streams.inner().clone();
    super::blocking(move || match request {
        Request::Select { name } => streams.select(&window, &name),
        Request::OpenFile { handle, path } => streams.transfer(handle, |out| out.open_file(&path)),
        Request::Write { handle, offset, base64 } => streams.transfer(handle, |out| out.write(offset, &base64)),
        Request::CloseFile { handle } => streams.transfer(handle, WorldDirectory::close_file),
        Request::Publish { handle } => streams.finish(handle, true),
        Request::Abort { handle } => streams.finish(handle, false),
    }).await
}

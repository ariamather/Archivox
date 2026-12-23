use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs::{self, File, Metadata, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, Weak};
use std::time::{Duration, Instant};
use tauri::{Manager, State, Webview, Window};
use tempfile::NamedTempFile;

mod selected;
pub(crate) use selected::SelectedReader;

const CHUNK_BYTES: usize = 512 * 1024;
const FILE_BYTES: u64 = 2 * 1024 * 1024 * 1024;
pub(crate) const BLUEPRINT_BYTES: u64 = 32 * 1024 * 1024;
fn blueprint_limit(format: &str) -> u64 {
    match format {
        "schem" | "litematic" => 128 * 1024 * 1024,
        "mcpack" => 256 * 1024 * 1024,
        _ => BLUEPRINT_BYTES,
    }
}
const SAFE_INTEGER: u64 = (1 << 53) - 1;
const MAX_HANDLES: usize = 8;
const IDLE_TIMEOUT: Duration = Duration::from_secs(15 * 60);
const SWEEP_INTERVAL: Duration = Duration::from_secs(30);
const HANDLE_CHARS: usize = 64;

type Result<T> = std::result::Result<T, StreamError>;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum StreamError {
    Request,
    Stale,
    Busy,
    Kind,
    Range,
    Encoding,
    Order,
    Receipt,
    Size,
    Path,
    Exists,
    Changed,
    Read,
    Write,
    Unavailable,
}

impl StreamError {
    fn message(self) -> String {
        match self {
            Self::Request => "工程包流请求无效。",
            Self::Stale => "工程包流已关闭或过期。",
            Self::Busy => "工程包流正忙，请等待当前操作完成。",
            Self::Kind => "工程包流不支持此操作。",
            Self::Range => "工程包流的字节范围无效。",
            Self::Encoding => "工程包流的分段编码无效。",
            Self::Order => "工程包写入的分段顺序或偏移无效。",
            Self::Receipt => "工程包写入的长度或校验值不匹配。",
            Self::Size => "工程包不能超过 2 GiB。",
            Self::Path => "请选择磁盘上的普通工程包或有效的保存位置。",
            Self::Exists => "工程包已存在。请另选一个新文件名。",
            Self::Changed => "所选文件或保存位置已更改，请重新选择。",
            Self::Read => "无法读取所选工程包。",
            Self::Write => "无法写入所选工程包。",
            Self::Unavailable => "工程包流暂不可用。",
        }
        .to_owned()
    }

    fn invalidates_handle(self) -> bool {
        matches!(self, Self::Changed | Self::Read | Self::Write)
    }
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "lowercase", deny_unknown_fields)]
enum Request {
    Open {},
    #[serde(rename = "openBlueprint")]
    OpenBlueprint {},
    Save {
        mode: SaveMode,
        #[serde(rename = "suggestedName")]
        suggested_name: String,
        #[serde(rename = "agentEvent")]
        agent_event: Option<String>,
    },
    Read {
        handle: String,
        offset: u64,
        length: u32,
    },
    Append {
        handle: String,
        seq: u64,
        offset: u64,
        base64: String,
    },
    Finish {
        handle: String,
        seq: u64,
        length: u64,
        sha256: String,
    },
    Abort {
        handle: String,
    },
    Close {
        handle: String,
    },
}

#[derive(Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum SaveMode {
    Site,
    Full,
    Current,
    Blueprint,
}

fn parse_request(request: Value) -> Result<Request> {
    serde_json::from_value(request).map_err(|_| StreamError::Request)
}

fn lowercase_hex(value: &str, length: usize) -> bool {
    value.len() == length && value.bytes().all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

fn new_handle() -> Result<String> {
    use std::fmt::Write as _;
    let mut entropy = [0; HANDLE_CHARS / 2];
    system_random(&mut entropy).map_err(|_| StreamError::Unavailable)?;
    let mut handle = String::with_capacity(HANDLE_CHARS);
    for byte in entropy {
        write!(handle, "{byte:02x}").expect("writing to a String is infallible");
    }
    Ok(handle)
}

#[cfg(unix)]
fn system_random(buffer: &mut [u8; HANDLE_CHARS / 2]) -> io::Result<()> {
    File::open("/dev/urandom")?.read_exact(buffer)
}

#[cfg(windows)]
fn system_random(buffer: &mut [u8; HANDLE_CHARS / 2]) -> io::Result<()> {
    #[link(name = "bcrypt")]
    extern "system" {
        fn BCryptGenRandom(
            algorithm: *mut std::ffi::c_void,
            buffer: *mut u8,
            length: u32,
            flags: u32,
        ) -> i32;
    }
    const USE_SYSTEM_PREFERRED_RNG: u32 = 2;
    // A null algorithm selects the system provider with this flag. The fixed-size
    // array remains writable for the entire call.
    let status = unsafe {
        BCryptGenRandom(
            std::ptr::null_mut(),
            buffer.as_mut_ptr(),
            buffer.len() as u32,
            USE_SYSTEM_PREFERRED_RNG,
        )
    };
    if status >= 0 {
        Ok(())
    } else {
        Err(io::Error::other("system randomness unavailable"))
    }
}

fn project_name(path: &Path) -> Result<String> {
    let leaf = path.file_name().ok_or(StreamError::Path)?.to_string_lossy();
    Ok(leaf.replace(|character: char| character == '\\' || character.is_control(), "_"))
}

#[cfg(unix)]
fn same_identity(left: &Metadata, right: &Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;
    left.dev() == right.dev() && left.ino() == right.ino()
}

#[cfg(windows)]
fn same_identity(left: &Metadata, right: &Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    left.creation_time() == right.creation_time()
}

fn same_file(left: &Metadata, right: &Metadata) -> bool {
    if !right.is_file()
        || !same_identity(left, right)
        || left.len() != right.len()
        || !matches!((left.modified(), right.modified()), (Ok(a), Ok(b)) if a == b)
    {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if (left.ctime(), left.ctime_nsec()) != (right.ctime(), right.ctime_nsec()) {
            return false;
        }
    }
    true
}

fn check_file(path: &Path, file: &File, expected: &Metadata) -> Result<()> {
    let observed = fs::symlink_metadata(path).map_err(|_| StreamError::Changed)?;
    let opened = file.metadata().map_err(|_| StreamError::Changed)?;
    if !same_file(expected, &observed) || !same_file(expected, &opened) {
        return Err(StreamError::Changed);
    }
    Ok(())
}

fn check_range(offset: u64, length: usize, limit: u64) -> Result<u64> {
    offset
        .checked_add(length as u64)
        .filter(|&end| length <= CHUNK_BYTES && end <= limit)
        .ok_or(StreamError::Range)
}

fn read_range(handle: &mut File, offset: u64, len: u32) -> Result<Vec<u8>> {
    let limit = handle.metadata().map_err(|_| StreamError::Read)?.len();
    check_range(offset, len as usize, limit.min(FILE_BYTES))?;
    handle.seek(SeekFrom::Start(offset)).map_err(|_| StreamError::Read)?;
    let mut bytes = vec![0; len as usize];
    handle.read_exact(&mut bytes).map_err(|_| StreamError::Read)?;
    Ok(bytes)
}

fn append_part(handle: &mut File, offset: u64, part: &[u8]) -> Result<()> {
    check_range(offset, part.len(), FILE_BYTES)?;
    if handle.metadata().map_err(|_| StreamError::Write)?.len() != offset {
        return Err(StreamError::Changed);
    }
    handle.seek(SeekFrom::Start(offset)).map_err(|_| StreamError::Write)?;
    handle.write_all(part).map_err(|_| StreamError::Write)
}

fn decode_part(encoded: &str) -> Result<Vec<u8>> {
    if encoded.len() > 4 * CHUNK_BYTES.div_ceil(3) {
        return Err(StreamError::Range);
    }
    let bytes = STANDARD.decode(encoded).map_err(|_| StreamError::Encoding)?;
    if bytes.len() > CHUNK_BYTES {
        return Err(StreamError::Range);
    }
    Ok(bytes)
}

struct Reader {
    path: PathBuf,
    file: Mutex<File>,
    baseline: Metadata,
}

impl Reader {
    fn open(path: PathBuf) -> Result<Self> {
        Self::open_selected(path, FILE_BYTES)
    }

    fn open_selected(path: PathBuf, limit: u64) -> Result<Self> {
        let baseline = fs::symlink_metadata(&path).map_err(|_| StreamError::Read)?;
        if !baseline.is_file() {
            return Err(StreamError::Path);
        }
        if baseline.len() > FILE_BYTES {
            return Err(StreamError::Size);
        }
        if baseline.len() > limit {
            return Err(StreamError::Range);
        }
        let mut options = OpenOptions::new();
        options.read(true);
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            // FILE_SHARE_READ denies concurrent write and delete access while open.
            options.share_mode(1);
        }
        #[cfg(any(target_os = "macos", target_os = "linux"))]
        {
            use std::os::unix::fs::OpenOptionsExt;
            // O_NONBLOCK prevents a substituted FIFO from blocking open.
            #[cfg(target_os = "macos")]
            const O_NONBLOCK: i32 = 0x0004;
            #[cfg(target_os = "linux")]
            const O_NONBLOCK: i32 = 0x0800;
            options.custom_flags(O_NONBLOCK);
        }
        let file = options.open(&path).map_err(|_| StreamError::Read)?;
        check_file(&path, &file, &baseline)?;
        Ok(Self { path, file: Mutex::new(file), baseline })
    }

    fn check(&self) -> Result<()> {
        let file = self.file.lock().map_err(|_| StreamError::Unavailable)?;
        check_file(&self.path, &file, &self.baseline)
    }

    fn read(&self, offset: u64, length: u32) -> Result<Vec<u8>> {
        check_range(offset, length as usize, self.baseline.len())?;
        let mut file = self.file.lock().map_err(|_| StreamError::Unavailable)?;
        check_file(&self.path, &file, &self.baseline)?;
        let bytes = read_range(&mut file, offset, length)?;
        check_file(&self.path, &file, &self.baseline)?;
        Ok(bytes)
    }
}

struct Destination {
    path: PathBuf,
    parent: Metadata,
    existing: Option<Metadata>,
}

impl Destination {
    fn inspect(path: &Path, may_overwrite: bool) -> Result<Self> {
        let name = path.file_name().ok_or(StreamError::Path)?;
        let parent = path.parent().ok_or(StreamError::Path)?;
        let parent_path = parent.canonicalize().map_err(|_| StreamError::Path)?;
        let parent = fs::symlink_metadata(&parent_path).map_err(|_| StreamError::Path)?;
        if !parent.is_dir() {
            return Err(StreamError::Path);
        }
        let path = parent_path.join(name);
        let existing = match fs::symlink_metadata(&path) {
            Ok(_) if !may_overwrite => return Err(StreamError::Exists),
            Ok(file) if file.is_file() => Some(file),
            Ok(_) => return Err(StreamError::Path),
            Err(error) if error.kind() == io::ErrorKind::NotFound => None,
            Err(_) => return Err(StreamError::Path),
        };
        Ok(Self { path, parent, existing })
    }

    fn parent_path(&self) -> &Path {
        self.path.parent().expect("destination has a canonical parent")
    }

    fn check_parent(&self) -> Result<()> {
        let parent = fs::symlink_metadata(self.parent_path()).map_err(|_| StreamError::Changed)?;
        if !parent.is_dir() || !same_identity(&self.parent, &parent) {
            return Err(StreamError::Changed);
        }
        Ok(())
    }

    fn check_overwrite(&self) -> Result<()> {
        if let Some(expected) = &self.existing {
            let observed = fs::symlink_metadata(&self.path).map_err(|_| StreamError::Changed)?;
            if !same_file(expected, &observed) {
                return Err(StreamError::Changed);
            }
        }
        Ok(())
    }
}

struct LastAppend {
    seq: u64,
    offset: u64,
    bytes: Vec<u8>,
}

struct Writer {
    limit: u64,
    destination: Destination,
    temporary: NamedTempFile,
    baseline: Metadata,
    next_seq: u64,
    offset: u64,
    digest: Sha256,
    last: Option<LastAppend>,
    agent: Option<super::library::AgentFileEffect>,
}

impl Writer {
    fn new(destination: Destination) -> Result<Self> {
        destination.check_parent()?;
        destination.check_overwrite()?;
        let temporary = tempfile::Builder::new()
            .prefix(".archivox-project-")
            .rand_bytes(32)
            .tempfile_in(destination.parent_path())
            .map_err(|_| StreamError::Write)?;
        let baseline = temporary.as_file().metadata().map_err(|_| StreamError::Write)?;
        Ok(Self {
            limit: FILE_BYTES,
            destination,
            temporary,
            baseline,
            next_seq: 0,
            offset: 0,
            digest: Sha256::new(),
            last: None,
            agent: None,
        })
    }

    fn check_temporary(&self) -> Result<()> {
        self.destination.check_parent()?;
        check_file(self.temporary.path(), self.temporary.as_file(), &self.baseline)
    }

    fn append(&mut self, seq: u64, offset: u64, bytes: Vec<u8>) -> Result<u64> {
        if seq >= SAFE_INTEGER {
            return Err(StreamError::Order);
        }
        let end = check_range(offset, bytes.len(), self.limit)?;
        if let Some(last) = &self.last {
            if seq == last.seq && offset == last.offset && bytes == last.bytes {
                self.check_temporary()?;
                return Ok(self.offset);
            }
        }
        if seq != self.next_seq || offset != self.offset {
            return Err(StreamError::Order);
        }
        self.check_temporary()?;
        append_part(self.temporary.as_file_mut(), offset, &bytes)?;
        self.baseline = self.temporary.as_file().metadata().map_err(|_| StreamError::Write)?;
        if self.baseline.len() != end {
            return Err(StreamError::Changed);
        }
        self.digest.update(&bytes);
        self.last = Some(LastAppend { seq, offset, bytes });
        self.next_seq += 1;
        self.offset = end;
        Ok(end)
    }

    fn prepare_finish(
        &self,
        seq: u64,
        length: u64,
        sha256: &str,
        sync: impl FnOnce(&File) -> io::Result<()>,
    ) -> Result<()> {
        if seq != self.next_seq
            || length != self.offset
            || !lowercase_hex(sha256, 64)
            || format!("{:x}", self.digest.clone().finalize()) != sha256
        {
            return Err(StreamError::Receipt);
        }
        self.check_temporary()?;
        sync(self.temporary.as_file()).map_err(|_| StreamError::Write)?;
        Ok(())
    }

    fn publish(self) -> Result<()> {
        self.check_temporary()?;
        self.destination.check_overwrite()?;
        let result = if self.destination.existing.is_some() {
            self.temporary.persist(&self.destination.path)
        } else {
            self.temporary.persist_noclobber(&self.destination.path)
        };
        match result {
            Ok(_) => Ok(()),
            Err(error) if error.error.kind() == io::ErrorKind::AlreadyExists => Err(StreamError::Exists),
            Err(_) => Err(StreamError::Write),
        }
    }
}

enum Stream {
    Reader(Arc<Reader>),
    Writer(Box<Writer>),
}

struct Slot {
    expires: Instant,
    // Allows trusted access to the same reader during an in-flight byte read.
    reader: Option<Weak<Reader>>,
    // A live slot with no stream contains a single in-flight operation.
    stream: Option<Stream>,
}

#[derive(Default)]
struct Registry {
    slots: HashMap<String, Slot>,
    generation: u64,
    closed: bool,
    picking: bool,
    operations: usize,
    sweeping: bool,
}

#[derive(Clone, Default)]
pub(crate) struct ProjectStreams(Arc<Mutex<Registry>>);

impl ProjectStreams {
    fn transfer(&self, request: Request) -> std::result::Result<Value, String> {
        let result = match request {
            Request::Read { handle, offset, length } => self.take(handle).and_then(|op| op.read(offset, length)),
            Request::Append { handle, seq, offset, base64 } => {
                if base64.len() > 4 * CHUNK_BYTES.div_ceil(3) { return Err(StreamError::Range.message()); }
                self.take(handle).and_then(|op| op.append(seq, offset, &base64))
            }
            Request::Finish { handle, seq, length, sha256 } => {
                if !lowercase_hex(&sha256, 64) { return Err(StreamError::Receipt.message()); }
                self.take(handle).and_then(|op| op.finish(seq, length, &sha256))
            }
            Request::Abort { handle } | Request::Close { handle } => self.close(&handle).map(|()| Value::Null),
            _ => Err(StreamError::Request),
        };
        result.map_err(StreamError::message)
    }


    fn lock(&self) -> Result<MutexGuard<'_, Registry>> {
        self.0.lock().map_err(|_| StreamError::Unavailable)
    }

    pub(crate) fn reset(&self, closed: bool) {
        if let Ok(mut registry) = self.lock() {
            registry.generation = registry.generation.wrapping_add(1);
            registry.closed = closed;
            let retired = std::mem::take(&mut registry.slots);
            drop(registry);
            drop(retired);
        }
    }

    fn expire(&self, now: Instant) -> Result<()> {
        let expired: Vec<_> = self.lock()?.slots.extract_if(|_, slot| now >= slot.expires).collect();
        drop(expired);
        Ok(())
    }

    fn begin_dialog(&self) -> Result<DialogLease> {
        self.expire(Instant::now())?;
        let mut registry = self.lock()?;
        if registry.closed {
            return Err(StreamError::Stale);
        }
        if registry.picking || registry.slots.len() >= MAX_HANDLES {
            return Err(StreamError::Busy);
        }
        if !registry.sweeping {
            let weak = Arc::downgrade(&self.0);
            std::thread::Builder::new()
                .name("project-stream-expiry".into())
                .spawn(move || loop {
                    std::thread::sleep(SWEEP_INTERVAL);
                    let Some(shared) = weak.upgrade() else { break };
                    if ProjectStreams(shared).expire(Instant::now()).is_err() {
                        break;
                    }
                })
                .map_err(|_| StreamError::Unavailable)?;
            registry.sweeping = true;
        }
        registry.picking = true;
        Ok(DialogLease { streams: self.clone(), generation: registry.generation })
    }

    fn take(&self, handle: String) -> Result<Operation> {
        if !lowercase_hex(&handle, HANDLE_CHARS) {
            return Err(StreamError::Stale);
        }
        let now = Instant::now();
        self.expire(now)?;
        let mut registry = self.lock()?;
        if registry.operations >= MAX_HANDLES {
            return Err(StreamError::Busy);
        }
        let slot = registry.slots.get_mut(&handle).ok_or(StreamError::Stale)?;
        let stream = slot.stream.take().ok_or(StreamError::Busy)?;
        slot.expires = now + IDLE_TIMEOUT;
        registry.operations += 1;
        Ok(Operation {
            streams: self.clone(),
            generation: registry.generation,
            handle,
            stream: Some(stream),
            restored: false,
        })
    }

    fn close(&self, handle: &str) -> Result<()> {
        if !lowercase_hex(handle, HANDLE_CHARS) {
            return Err(StreamError::Stale);
        }
        let retired = self.lock()?.slots.remove(handle);
        drop(retired);
        Ok(())
    }
}

struct DialogLease {
    streams: ProjectStreams,
    generation: u64,
}

impl DialogLease {
    fn live(&self, registry: &Registry) -> Result<()> {
        if registry.closed || registry.generation != self.generation {
            return Err(StreamError::Stale);
        }
        Ok(())
    }

    fn check(&self) -> Result<()> {
        let registry = self.streams.lock()?;
        self.live(&registry)
    }

    fn register(self, stream: Stream) -> Result<String> {
        let handle = new_handle()?;
        let reader = match &stream {
            Stream::Reader(reader) => Some(Arc::downgrade(reader)),
            Stream::Writer(_) => None,
        };
        let mut registry = self.streams.lock()?;
        self.live(&registry)?;
        if registry.slots.contains_key(&handle) || registry.slots.len() >= MAX_HANDLES {
            return Err(StreamError::Busy);
        }
        registry.slots.insert(handle.clone(), Slot {
            expires: Instant::now() + IDLE_TIMEOUT,
            reader,
            stream: Some(stream),
        });
        Ok(handle)
    }
}

impl Drop for DialogLease {
    fn drop(&mut self) {
        if let Ok(mut registry) = self.streams.lock() {
            registry.picking = false;
        }
    }
}

struct Operation {
    streams: ProjectStreams,
    generation: u64,
    handle: String,
    stream: Option<Stream>,
    restored: bool,
}

impl Operation {
    fn live_slot<'a>(&self, registry: &'a mut Registry) -> Result<&'a mut Slot> {
        if registry.generation != self.generation {
            return Err(StreamError::Stale);
        }
        registry.slots.get_mut(&self.handle)
            .filter(|slot| slot.expires > Instant::now())
            .ok_or(StreamError::Stale)
    }

    fn check(&self) -> Result<()> {
        let mut registry = self.streams.lock()?;
        self.live_slot(&mut registry)?;
        Ok(())
    }

    fn complete(mut self, result: Result<Value>) -> Result<Value> {
        if result.as_ref().is_err_and(|error| error.invalidates_handle()) {
            return result;
        }
        let mut registry = self.streams.lock()?;
        let slot = self.live_slot(&mut registry)?;
        slot.stream = self.stream.take();
        slot.expires = Instant::now() + IDLE_TIMEOUT;
        self.restored = true;
        result
    }

    fn read(mut self, offset: u64, length: u32) -> Result<Value> {
        self.check()?;
        let result = match self.stream.as_mut() {
            Some(Stream::Reader(reader)) => reader.read(offset, length)
                .map(|bytes| json!({ "base64": STANDARD.encode(bytes) })),
            _ => Err(StreamError::Kind),
        };
        self.complete(result)
    }

    fn append(mut self, seq: u64, offset: u64, encoded: &str) -> Result<Value> {
        self.check()?;
        let result = match self.stream.as_mut() {
            Some(Stream::Writer(writer)) => decode_part(encoded)
                .and_then(|bytes| writer.append(seq, offset, bytes))
                .map(|offset| json!({ "offset": offset })),
            _ => Err(StreamError::Kind),
        };
        self.complete(result)
    }

    fn finish(self, seq: u64, length: u64, sha256: &str) -> Result<Value> {
        self.finish_with_sync(seq, length, sha256, File::sync_all)
    }

    fn finish_with_sync(
        mut self,
        seq: u64,
        length: u64,
        sha256: &str,
        sync: impl FnOnce(&File) -> io::Result<()>,
    ) -> Result<Value> {
        self.check()?;
        if !matches!(&self.stream, Some(Stream::Writer(_))) {
            return self.complete(Err(StreamError::Kind));
        }
        let Some(Stream::Writer(mut writer)) = self.stream.take() else { unreachable!() };
        writer.prepare_finish(seq, length, sha256, sync)?;
        if let Some(agent) = &writer.agent { agent.recheck().map_err(|_| StreamError::Stale)?; }
        let mut registry = self.streams.lock()?;
        // Sync can block. An abort or navigation that occurred during sync
        // removes the slot before this final publication fence.
        self.live_slot(&mut registry)?;
        registry.slots.remove(&self.handle);
        let mut effect = writer.agent.take();
        if let Some(agent) = &mut effect { agent.publishing(); }
        writer.publish()?;
        drop(registry);
        if let Some(effect) = effect { effect.committed(); }
        Ok(json!({ "length": length, "sha256": sha256 }))
    }
}

impl Drop for Operation {
    fn drop(&mut self) {
        if let Ok(mut registry) = self.streams.lock() {
            if !self.restored && registry.generation == self.generation {
                registry.slots.remove(&self.handle);
            }
            registry.operations -= 1;
        }
    }
}

fn open_dialog(window: &Window, lease: DialogLease) -> std::result::Result<Value, String> {
    lease.check().map_err(StreamError::message)?;
    let Some(path) = super::files::pick_project_stream_source(window)? else { return Ok(Value::Null) };
    open_selected_project(path, lease)
}

fn open_selected_project(path: PathBuf, lease: DialogLease) -> std::result::Result<Value, String> {
    lease.check().map_err(StreamError::message)?;
    let name = project_name(&path).map_err(StreamError::message)?;
    let reader = Reader::open(path).map_err(StreamError::message)?;
    let length = reader.baseline.len();
    let handle = lease.register(Stream::Reader(Arc::new(reader))).map_err(StreamError::message)?;
    Ok(json!({ "handle": handle, "name": name, "length": length }))
}

fn open_blueprint_dialog(window: &Window, lease: DialogLease) -> std::result::Result<Value, String> {
    lease.check().map_err(StreamError::message)?;
    let Some((path, format)) = super::files::pick_blueprint_stream_source(window)? else { return Ok(Value::Null); };
    lease.check().map_err(StreamError::message)?;
    let name = path.file_name().ok_or_else(|| StreamError::Path.message())?.to_string_lossy().into_owned();
    let reader = Reader::open_selected(path, blueprint_limit(format)).map_err(StreamError::message)?;
    let length = reader.baseline.len();
    let handle = lease.register(Stream::Reader(Arc::new(reader))).map_err(StreamError::message)?;
    Ok(json!({ "handle": handle, "name": name, "length": length, "format": format }))
}

fn save_dialog(
    window: &Window,
    lease: DialogLease,
    mode: SaveMode,
    suggested_name: &str,
    agent_event: Option<String>,
) -> std::result::Result<Value, String> {
    lease.check().map_err(StreamError::message)?;
    let current_only = mode == SaveMode::Current;
    let (kind, project_mode) = match mode {
        SaveMode::Full => (super::files::FileKind::Voxelproj, Some("full")),
        SaveMode::Current => (super::files::FileKind::Voxelproj, Some("current")),
        SaveMode::Blueprint => (super::files::FileKind::blueprint(suggested_name)?, None),
        SaveMode::Site if agent_event.is_none() => (super::files::FileKind::Voxelsite, None),
        SaveMode::Site => return Err(StreamError::Request.message()),
    };
    let agent = agent_event.map(|event| super::library::begin_agent_file_effect(window.app_handle(), window.label(),
        event, kind.extension(), project_mode)).transpose()?;
    let Some((path, may_overwrite)) =
        super::files::pick_project_stream_destination(window, suggested_name, current_only, kind)?
    else {
        if let Some(agent) = agent { agent.declined(); }
        return Ok(Value::Null);
    };
    lease.check().map_err(StreamError::message)?;
    let name = project_name(&path).map_err(StreamError::message)?;
    let destination = Destination::inspect(&path, may_overwrite).map_err(StreamError::message)?;
    if destination.existing.is_some()
        && !super::files::confirm_project_stream_overwrite(window, &name)
    {
        if let Some(agent) = agent { agent.declined(); }
        return Ok(Value::Null);
    }
    lease.check().map_err(StreamError::message)?;
    if let Some(agent) = &agent { agent.recheck()?; }
    let mut writer = Writer::new(destination).map_err(StreamError::message)?;
    if mode == SaveMode::Blueprint { writer.limit = blueprint_limit(kind.extension()); }
    writer.agent = agent;
    let handle = lease.register(Stream::Writer(Box::new(writer))).map_err(StreamError::message)?;
    Ok(json!({ "handle": handle, "name": name }))
}

#[tauri::command]
pub(crate) async fn voxel_project_stream(
    webview: Webview,
    streams: State<'_, ProjectStreams>,
    request: Value,
) -> std::result::Result<Value, String> {
    let window = webview.window();
    if webview.label() != "main" || window.label() != "main" {
        return Err(StreamError::Stale.message());
    }
    let request = parse_request(request).map_err(StreamError::message)?;
    match request {
        Request::Open {} => {
            let lease = streams.begin_dialog().map_err(StreamError::message)?;
            super::blocking(move || open_dialog(&window, lease)).await
        }
        Request::OpenBlueprint {} => {
            let lease = streams.begin_dialog().map_err(StreamError::message)?;
            super::blocking(move || open_blueprint_dialog(&window, lease)).await
        }
        Request::Save { mode, suggested_name, agent_event } => {
            if suggested_name.len() > CHUNK_BYTES {
                return Err(StreamError::Request.message());
            }
            let lease = streams.begin_dialog().map_err(StreamError::message)?;
            super::blocking(move || save_dialog(&window, lease, mode, &suggested_name, agent_event)).await
        }
        transfer @ (Request::Abort { .. } | Request::Close { .. }) => streams.transfer(transfer),
        transfer => {
            let streams = streams.inner().clone();
            super::blocking(move || streams.transfer(transfer)).await
        }
    }
}


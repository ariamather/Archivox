use std::io::{self, BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, ExitStatus, Stdio};
use std::sync::{mpsc, Arc, Condvar, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager, State};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::oneshot;
use serde_json::{json, Value};
use crate::library::AgentDocument;

const RELAY_PORT: u16 = 4189;
const HEALTH_CONNECT_TIMEOUT: Duration = Duration::from_millis(3_500);
const HEALTH_READ_TIMEOUT: Duration = Duration::from_millis(400);
const MAX_HEALTH_RESPONSE: u64 = 8_192;
const STARTUP_TIMEOUT: Duration = Duration::from_secs(6);
const CANDIDATE_REAP_TIMEOUT: Duration = Duration::from_secs(1);
const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(2);
const SHUTTING_DOWN: &str = "应用正在退出。";
const STUDIO_AGENT: &str = "Local Agent relay delivery is unavailable";
// Existing relay studioInputBytes, plus room for the bounded poll envelope.
const AGENT_RELAY_REPLY_BYTES: usize = 131_072 + MAX_HEALTH_RESPONSE as usize;

/// The native Studio document owns registration and receives poll replies
/// directly. Bulk result uploads keep their existing browser transport.
pub(crate) async fn studio_agent(document: AgentDocument, origin: &str, request: Value) -> Result<Value, String> {
    if request["version"] != 3 || request.as_object().is_none_or(|object| object.len() != 4) {
        return Err(STUDIO_AGENT.into());
    }
    let path = request["path"].as_str().filter(|path| matches!(*path, "connect" | "poll" | "close")).ok_or(STUDIO_AGENT)?;
    let body = &request["body"];
    let lease = body["lease"].as_str().filter(|id| id.len() == 36 && id.bytes().all(|byte| byte.is_ascii_hexdigit() || byte == b'-'))
        .ok_or(STUDIO_AGENT)?;
    if path == "poll" {
        let (owner, lease, origin) = (document.clone(), lease.to_owned(), origin.to_owned());
        super::blocking(move || owner.relay_poll(&lease, &origin)).await?;
    }
    if path == "close" {
        let (owner, lease, origin) = (document.clone(), lease.to_owned(), origin.to_owned());
        super::blocking(move || owner.relay_retire(&lease, &origin)).await?;
    }
    let timeout = match path { "poll" => 12, "connect" => 5, _ => 4 };
    let client = reqwest::Client::builder().no_proxy().redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(timeout)).build().map_err(|_| STUDIO_AGENT)?;
    let mut response = client.post(format!("http://127.0.0.1:{RELAY_PORT}/studio/{path}"))
        .header("Origin", origin).json(body).send().await.map_err(|_| STUDIO_AGENT)?;
    let status = response.status().as_u16();
    let expires = response.headers().get("X-Voxel-Lease-Until").and_then(|value| value.to_str().ok()).and_then(|value| value.parse::<i64>().ok());
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| STUDIO_AGENT)? {
        if chunk.len() > AGENT_RELAY_REPLY_BYTES - bytes.len() { return Err(STUDIO_AGENT.into()); }
        bytes.extend_from_slice(&chunk);
    }
    let reply: Value = if bytes.is_empty() { Value::Null } else { serde_json::from_slice(&bytes).map_err(|_| STUDIO_AGENT)? };
    let (lease, origin) = (lease.to_owned(), origin.to_owned());
    let event = match (path, status) {
        ("connect", 201) if body["expectedMode"] == "local" && reply["mode"] == "local" && reply["status"] == "connected" => {
            let session = body["sessionId"].as_str().ok_or(STUDIO_AGENT)?.to_owned();
            let project = body["projectId"].as_str().ok_or(STUDIO_AGENT)?.to_owned();
            let until = reply["leaseUntil"].as_i64().ok_or(STUDIO_AGENT)?;
            super::blocking(move || document.relay_registered(&lease, &origin, &session, &project, until)).await?;
            Value::Null
        }
        ("poll", 200) => {
            let project = body["projectId"].as_str().map(str::to_owned);
            let until = expires.ok_or(STUDIO_AGENT)?;
            let delivery = reply.clone();
            super::blocking(move || document.relay_delivery(&lease, &origin, project.as_deref(), until, &delivery)).await?
        }
        ("poll", 410) => {
            super::blocking(move || document.relay_retire(&lease, &origin)).await?;
            Value::Null
        }
        _ => Value::Null,
    };
    Ok(json!({"status": status, "body": reply, "leaseUntil": expires, "event": event}))
}

pub struct RelayStarter {
    ensure_lock: tokio::sync::Mutex<()>,
    lifecycle: Arc<RelayLifecycle>,
    startup_timeout: Duration,
}

impl Default for RelayStarter {
    fn default() -> Self {
        Self {
            ensure_lock: Default::default(),
            lifecycle: Default::default(),
            startup_timeout: STARTUP_TIMEOUT,
        }
    }
}

#[derive(Default)]
struct RelayLifecycle {
    state: Mutex<RelayState>,
    changed: Condvar,
}

#[derive(Default)]
struct RelayState {
    shutting_down: bool,
    cancel_startup: Option<mpsc::Sender<StartupSignal>>,
    sidecar: Sidecar,
}

#[derive(Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
enum RelayStartCode {
    Incompatible,
    MissingComponent,
    Unavailable,
}

#[derive(Debug, PartialEq, Eq, serde::Serialize)]
pub struct RelayStartError {
    code: RelayStartCode,
    message: String,
}

impl RelayStartError {
    fn new(code: RelayStartCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    fn unavailable(message: impl Into<String>) -> Self {
        Self::new(RelayStartCode::Unavailable, message)
    }
}

enum StartupSignal {
    Listening,
    Unconfirmed,
    Shutdown,
}

#[derive(Default)]
enum Sidecar {
    #[default]
    Idle,
    Running {
        _stdin: ChildStdin,
    },
    Releasing,
    Exited(io::Result<ExitStatus>),
}

impl Sidecar {
    fn release_stdin(&mut self) {
        if matches!(self, Self::Running { .. }) {
            *self = Self::Releasing;
        }
    }
}

impl RelayStarter {
    async fn ensure(
        &self,
        port: u16,
        make_command: impl FnOnce() -> Result<Command, RelayStartError>,
    ) -> Result<(), RelayStartError> {
        let _ensure = self.ensure_lock.lock().await;
        {
            let state = self.lifecycle.state.lock().unwrap();
            if state.shutting_down {
                return Err(RelayStartError::unavailable(SHUTTING_DOWN));
            }
            if state.cancel_startup.is_some() {
                return Err(RelayStartError::unavailable("本机 MCP 中继正在启动。请重试。"));
            }
        }
        match wait_for_draining(port).await {
            Probe::Ready => return self.check_shutdown(),
            Probe::NoListener => {}
            probe => return Err(probe_error(probe, port)),
        }

        self.check_shutdown()?;
        let launched = self.spawn(make_command()?, port)?;
        let startup = tokio::time::timeout(self.startup_timeout + CANDIDATE_REAP_TIMEOUT, launched)
            .await
            .map_err(|_| RelayStartError::unavailable("等待本机 MCP 中继启动及回收超时。"))?
            .map_err(|_| RelayStartError::unavailable("无法启动本机 MCP 中继。"))?;

        // Check health after our child confirmed its bind or was reaped. In the
        // latter case another relay can have won the bind race.
        let probe = wait_for_draining(port).await;
        let state = self.lifecycle.state.lock().unwrap();
        if state.shutting_down {
            return Err(RelayStartError::unavailable(SHUTTING_DOWN));
        }
        match probe {
            Probe::Ready => return Ok(()),
            Probe::NoListener => {}
            _ => return Err(probe_error(probe, port)),
        }

        let message = format!("中继启动失败。请检查 Node.js 版本及本机端口 {port} 是否被占用。");
        let message = match (startup, &state.sidecar) {
            (Err(detail), _) => format!("{message} ({detail})"),
            (Ok(()), Sidecar::Exited(status)) => {
                format!("{message} ({})", exit_description(status))
            }
            (Ok(()), _) => message,
        };
        Err(RelayStartError::unavailable(message))
    }

    fn check_shutdown(&self) -> Result<(), RelayStartError> {
        if self.lifecycle.state.lock().unwrap().shutting_down {
            Err(RelayStartError::unavailable(SHUTTING_DOWN))
        } else {
            Ok(())
        }
    }

    fn spawn(
        &self,
        command: Command,
        port: u16,
    ) -> Result<oneshot::Receiver<Result<(), String>>, RelayStartError> {
        let mut state = self.lifecycle.state.lock().unwrap();
        if state.shutting_down {
            return Err(RelayStartError::unavailable(SHUTTING_DOWN));
        }
        if state.cancel_startup.is_some()
            || !matches!(state.sidecar, Sidecar::Idle | Sidecar::Exited(_))
        {
            return Err(RelayStartError::unavailable("本机 MCP 中继暂时无法响应。请重试。"));
        }
        let (signal, startup) = mpsc::channel();
        let (sender, receiver) = oneshot::channel();
        let lifecycle = Arc::clone(&self.lifecycle);
        let timeout = self.startup_timeout;
        let stdout_signal = signal.clone();
        std::thread::Builder::new()
            .spawn(move || {
                let result = start_candidate(command, port, timeout, stdout_signal, startup);
                let mut state = lifecycle.state.lock().unwrap();
                state.cancel_startup = None;
                lifecycle.changed.notify_all();

                let mut child = match result {
                    Ok(child) => child,
                    Err(error) => {
                        drop(state);
                        let report = format!("Unable to start Archivox MCP relay: {error}");
                        let _ = sender.send(Err(error));
                        eprintln!("{report}");
                        return;
                    }
                };
                // Child::wait closes any stdin still held by Child.
                state.sidecar = Sidecar::Running {
                    _stdin: child.stdin.take().unwrap(),
                };
                if state.shutting_down {
                    state.sidecar.release_stdin();
                }
                drop(state);
                let weak_lifecycle = Arc::downgrade(&lifecycle);
                drop(lifecycle);
                let _ = sender.send(Ok(()));

                let pid = child.id();
                let exit = child.wait();
                if let Some(lifecycle) = weak_lifecycle.upgrade() {
                    let mut state = lifecycle.state.lock().unwrap();
                    let unexpected = matches!(state.sidecar, Sidecar::Running { .. });
                    let report = (unexpected || !exit.as_ref().is_ok_and(ExitStatus::success))
                        .then(|| exit_description(&exit));
                    state.sidecar = Sidecar::Exited(exit);
                    lifecycle.changed.notify_all();
                    drop(state);
                    if let Some(report) = report {
                        let reason = if unexpected {
                            "exited unexpectedly"
                        } else {
                            "failed to shut down cleanly"
                        };
                        eprintln!("Archivox MCP relay (PID {pid}) {reason}: {report}");
                    }
                }
            })
            .map_err(|error| RelayStartError::unavailable(format!("无法启动本机 MCP 中继。({error})")))?;
        state.cancel_startup = Some(signal);
        Ok(receiver)
    }

    pub fn shutdown(&self) {
        let mut state = self.lifecycle.state.lock().unwrap();
        state.shutting_down = true;
        if let Some(candidate) = &state.cancel_startup {
            let _ = candidate.send(StartupSignal::Shutdown);
        }
        state.sidecar.release_stdin();
        let (state, result) = self
            .lifecycle
            .changed
            .wait_timeout_while(state, SHUTDOWN_TIMEOUT, |state| {
                state.cancel_startup.is_some() || matches!(state.sidecar, Sidecar::Releasing)
            })
            .unwrap();
        drop(state);
        if result.timed_out() {
            eprintln!("Archivox MCP relay shutdown is still in progress");
        }
    }
}

fn start_candidate(
    mut command: Command,
    port: u16,
    timeout: Duration,
    signal: mpsc::Sender<StartupSignal>,
    startup: mpsc::Receiver<StartupSignal>,
) -> Result<Child, String> {
    if matches!(startup.try_recv(), Ok(StartupSignal::Shutdown)) {
        return Err(SHUTTING_DOWN.into());
    }
    let mut child = command
        .env("VOXEL_RELAY_PORT", port.to_string())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|error| error.to_string())?;

    let stdout = child.stdout.take().unwrap();
    let expected = format!("Archivox MCP listening at http://127.0.0.1:{port}/mcp");
    let reader = std::thread::Builder::new().spawn(move || {
        let mut line = String::new();
        let listening = BufReader::new(stdout).read_line(&mut line).is_ok()
            && line
                .strip_suffix('\n')
                .map(|line| line.strip_suffix('\r').unwrap_or(line))
                == Some(expected.as_str());
        let _ = signal.send(if listening {
            StartupSignal::Listening
        } else {
            StartupSignal::Unconfirmed
        });
    });
    let reason = match reader {
        Ok(_) => {
            let confirmation = startup.recv_timeout(timeout);
            if matches!(confirmation, Ok(StartupSignal::Listening))
                || matches!(startup.try_recv(), Ok(StartupSignal::Listening))
            {
                return Ok(child);
            }
            match confirmation {
                Ok(StartupSignal::Shutdown) => SHUTTING_DOWN.into(),
                Ok(_) => "未收到中继监听确认".into(),
                Err(error) => format!("等待中继监听确认失败: {error}"),
            }
        }
        Err(error) => format!("无法读取中继监听确认: {error}"),
    };

    // Only a locally spawned child without a binding confirmation reaches here.
    match reap_candidate(child) {
        Ok(status) => Err(format!("{reason}, {status}")),
        Err(error) => Err(format!("{reason}, 回收中继候选失败: {error}")),
    }
}

fn reap_candidate(mut child: Child) -> io::Result<ExitStatus> {
    drop(child.stdin.take());
    if let Ok(Some(status)) = child.try_wait() {
        return Ok(status);
    }
    let _ = child.kill();
    // The supervisor retains the child even if the caller's cleanup deadline elapses.
    child.wait()
}

fn exit_description(exit: &io::Result<ExitStatus>) -> String {
    match exit {
        Ok(status) => status.to_string(),
        Err(error) => error.to_string(),
    }
}

#[derive(Debug, PartialEq, Eq)]
enum Probe {
    NoListener,
    Ready,
    Draining,
    Incompatible,
    Timeout,
    Unavailable,
}

fn classify_health(health: serde_json::Value) -> Probe {
    use serde_json::json;
    if health.as_object().map(|fields| fields.len()) != Some(6)
        || health["ok"] != json!(true)
        || health["service"] != "voxel-studio-relay"
        || health["protocol"].as_u64() != Some(2)
        || health["mode"] != "local"
        || health["surface"] != "standalone"
    {
        return Probe::Incompatible;
    }
    match health["accepting"].as_bool() {
        Some(true) => Probe::Ready,
        Some(false) => Probe::Draining,
        None => Probe::Incompatible,
    }
}

fn parse_health_response(bytes: &[u8]) -> Probe {
    let Some(split) = bytes.windows(4).position(|window| window == b"\r\n\r\n") else {
        return Probe::Incompatible;
    };
    let head = &bytes[..split];
    let status_line = head
        .windows(2)
        .position(|window| window == b"\r\n")
        .map_or(head, |end| &head[..end]);
    let status_ok = status_line == b"HTTP/1.1 200"
        || status_line.starts_with(b"HTTP/1.1 200 ")
        || status_line == b"HTTP/1.0 200"
        || status_line.starts_with(b"HTTP/1.0 200 ");
    if !status_ok {
        return Probe::Incompatible;
    }
    match serde_json::from_slice(&bytes[split + 4..]) {
        Ok(health) => classify_health(health),
        Err(_) => Probe::Incompatible,
    }
}

async fn ready(port: u16) -> Probe {
    let mut stream = match tokio::time::timeout(
        HEALTH_CONNECT_TIMEOUT,
        TcpStream::connect(("127.0.0.1", port)),
    )
    .await
    {
        Ok(Ok(stream)) => stream,
        Ok(Err(error)) if error.kind() == io::ErrorKind::ConnectionRefused => {
            return Probe::NoListener;
        }
        Ok(Err(_)) => return Probe::Unavailable,
        Err(_) => return Probe::Timeout,
    };
    let request = format!("GET /health HTTP/1.0\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n");
    match tokio::time::timeout(HEALTH_READ_TIMEOUT, async {
        stream.write_all(request.as_bytes()).await?;
        let mut response = Vec::new();
        stream.take(MAX_HEALTH_RESPONSE).read_to_end(&mut response).await?;
        Ok::<_, io::Error>(response)
    })
    .await
    {
        Ok(Ok(bytes)) => parse_health_response(&bytes),
        Ok(Err(_)) => Probe::Unavailable,
        Err(_) => Probe::Timeout,
    }
}

async fn wait_for_draining(port: u16) -> Probe {
    let deadline = Instant::now() + Duration::from_millis(1_200);
    loop {
        let probe = ready(port).await;
        if probe != Probe::Draining || Instant::now() >= deadline {
            return probe;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

fn probe_error(probe: Probe, port: u16) -> RelayStartError {
    match probe {
        Probe::Incompatible => RelayStartError::new(
            RelayStartCode::Incompatible,
            format!("端口 {port} 上的服务与本机 MCP 中继不兼容。请退出旧服务或升级。"),
        ),
        Probe::Draining => RelayStartError::unavailable(format!("端口 {port} 上的本机 MCP 中继正在退出。请重试。")),
        Probe::Timeout => RelayStartError::unavailable(format!("检查端口 {port} 上的本机 MCP 中继超时。请重试。")),
        Probe::Unavailable => RelayStartError::unavailable(format!("端口 {port} 上的本机 MCP 中继暂时无法响应。请重试。")),
        _ => unreachable!("only failed probes are reported"),
    }
}

fn node_path() -> Option<PathBuf> {
    #[cfg(any(target_os = "macos", windows))]
    if let Ok(executable) = std::env::current_exe() {
        let bundled = executable.with_file_name(if cfg!(windows) {
            "archivox-node.exe"
        } else {
            "archivox-node"
        });
        if bundled.is_file() {
            return Some(bundled);
        }
    }
    let standard = std::env::var_os("ProgramFiles")
        .map(PathBuf::from)
        .map(|path| path.join("nodejs").join("node.exe"));
    if let Some(exe) = standard.filter(|path| path.is_file()) {
        return Some(exe);
    }
    let name = if cfg!(windows) { "node.exe" } else { "node" };
    let path = std::env::var_os("PATH").unwrap_or_default();
    let configured = std::env::split_paths(&path)
        .filter(|dir| dir.is_absolute())
        .map(|dir| dir.join(name))
        .find(|exe| exe.is_file());
    #[cfg(target_os = "macos")]
    {
        // Finder-launched applications do not inherit the interactive shell's PATH.
        return configured.or_else(|| {
            [
                "/opt/homebrew/bin/node",
                "/usr/local/bin/node",
                "/opt/local/bin/node",
            ]
            .into_iter()
            .map(PathBuf::from)
            .find(|exe| exe.is_file())
        });
    }
    #[cfg(not(target_os = "macos"))]
    configured
}

fn relay_command(script: &Path) -> Result<Command, RelayStartError> {
    let node = node_path().ok_or_else(|| {
        RelayStartError::new(
            RelayStartCode::MissingComponent,
            "桌面 MCP 需要本机安装 Node.js 24 或更新版本。",
        )
    })?;
    let directory = script.parent().ok_or_else(|| RelayStartError::unavailable("无法读取中继目录。"))?;
    let entry = script.file_name().ok_or_else(missing_relay_script)?;
    let mut command = Command::new(node);
    #[cfg(target_os = "macos")]
    // The relay is plain JavaScript. Run without JIT so the signed sidecar
    // works under hardened runtime without executable-memory entitlements.
    command.arg("--jitless");
    command
        // Tauri can return a Windows verbatim path that Node cannot load as an entry argument.
        .current_dir(directory)
        .arg(entry)
        .arg("--parent-stdin")
        .env_remove("NODE_OPTIONS");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    Ok(command)
}

fn missing_relay_script() -> RelayStartError {
    RelayStartError::new(RelayStartCode::MissingComponent, "安装目录中缺少 MCP 中继。")
}

#[tauri::command]
pub async fn relay_start(app: AppHandle, state: State<'_, RelayStarter>) -> Result<(), RelayStartError> {
    state
        .ensure(RELAY_PORT, || {
            let script = app
                .path()
                .resource_dir()
                .map_err(|_| {
                    RelayStartError::unavailable(if cfg!(target_os = "macos") {
                        "无法读取中继目录。请将应用复制到「应用程序」，直接打开应用并重试。"
                    } else {
                        "无法读取中继目录。"
                    })
                })?
                .join("relay/server.mjs");
            match script.metadata() {
                Ok(metadata) if metadata.is_file() => relay_command(&script),
                Ok(_) => Err(missing_relay_script()),
                Err(error) if error.kind() == io::ErrorKind::NotFound => Err(missing_relay_script()),
                Err(error) => Err(RelayStartError::unavailable(format!("无法读取 MCP 中继。({error})"))),
            }
        })
        .await
}


use std::io::{self, BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, ExitStatus, Stdio};
use std::sync::{mpsc, Arc, Condvar, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager, State};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::oneshot;

const RELAY_PORT: u16 = 4189;
const HEALTH_CONNECT_TIMEOUT: Duration = Duration::from_millis(3_500);
const HEALTH_READ_TIMEOUT: Duration = Duration::from_millis(400);
const MAX_HEALTH_RESPONSE: u64 = 8_192;
const STARTUP_TIMEOUT: Duration = Duration::from_secs(6);
const CANDIDATE_REAP_TIMEOUT: Duration = Duration::from_secs(1);
const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(2);
const SHUTTING_DOWN: &str = "应用正在退出。";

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
        make_command: impl FnOnce() -> Result<Command, String>,
    ) -> Result<(), String> {
        let _ensure = self.ensure_lock.lock().await;
        {
            let state = self.lifecycle.state.lock().unwrap();
            if state.shutting_down {
                return Err(SHUTTING_DOWN.into());
            }
            if state.cancel_startup.is_some() {
                return Err("本机 MCP 中继正在启动。请重试。".into());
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
            .map_err(|_| "等待本机 MCP 中继启动及回收超时。")?
            .map_err(|_| "无法启动本机 MCP 中继。")?;

        // Check health after our child confirmed its bind or was reaped. In the
        // latter case another relay can have won the bind race.
        let probe = wait_for_draining(port).await;
        let state = self.lifecycle.state.lock().unwrap();
        if state.shutting_down {
            return Err(SHUTTING_DOWN.into());
        }
        match probe {
            Probe::Ready => return Ok(()),
            Probe::NoListener => {}
            _ => return Err(probe_error(probe, port)),
        }

        let message = format!("中继启动失败。请检查 Node.js 版本及本机端口 {port} 是否被占用。");
        match (startup, &state.sidecar) {
            (Err(detail), _) => Err(format!("{message} ({detail})")),
            (Ok(()), Sidecar::Exited(status)) => {
                Err(format!("{message} ({})", exit_description(status)))
            }
            (Ok(()), _) => Err(message),
        }
    }

    fn check_shutdown(&self) -> Result<(), String> {
        if self.lifecycle.state.lock().unwrap().shutting_down {
            Err(SHUTTING_DOWN.into())
        } else {
            Ok(())
        }
    }

    fn spawn(
        &self,
        command: Command,
        port: u16,
    ) -> Result<oneshot::Receiver<Result<(), String>>, String> {
        let mut state = self.lifecycle.state.lock().unwrap();
        if state.shutting_down {
            return Err(SHUTTING_DOWN.into());
        }
        if state.cancel_startup.is_some()
            || !matches!(state.sidecar, Sidecar::Idle | Sidecar::Exited(_))
        {
            return Err("本机 MCP 中继暂时无法响应。请重试。".into());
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
            .map_err(|error| format!("无法启动本机 MCP 中继。({error})"))?;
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
        Ok(Err(_)) => return Probe::Incompatible,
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
        Ok(Err(_)) => Probe::Incompatible,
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

fn probe_error(probe: Probe, port: u16) -> String {
    match probe {
        Probe::Incompatible => format!("端口 {port} 上的服务与本机 MCP 中继不兼容。请退出旧服务或升级。"),
        Probe::Draining => format!("端口 {port} 上的本机 MCP 中继正在退出。请重试。"),
        Probe::Timeout => format!("检查端口 {port} 上的本机 MCP 中继超时。请重试。"),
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

fn relay_command(script: &Path) -> Result<Command, String> {
    let node = node_path().ok_or("桌面 MCP 需要本机安装 Node.js 24 或更新版本。")?;
    let directory = script.parent().ok_or("无法读取中继目录。")?;
    let entry = script.file_name().ok_or("安装目录中缺少 MCP 中继。")?;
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

#[tauri::command]
pub async fn relay_start(app: AppHandle, state: State<'_, RelayStarter>) -> Result<(), String> {
    state
        .ensure(RELAY_PORT, || {
            let script = app
                .path()
                .resource_dir()
                .map_err(|_| {
                    if cfg!(target_os = "macos") {
                        "无法读取中继目录。请将应用复制到「应用程序」，直接打开应用并重试。"
                    } else {
                        "无法读取中继目录。"
                    }
                })?
                .join("relay/server.mjs");
            if !script.is_file() {
                return Err("安装目录中缺少 MCP 中继。".into());
            }
            relay_command(&script)
        })
        .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use std::net::TcpListener;

    fn available_port() -> u16 {
        TcpListener::bind(("127.0.0.1", 0))
            .unwrap()
            .local_addr()
            .unwrap()
            .port()
    }

    fn relay_script() -> PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../relay/server.mjs")
    }

    fn test_relay_command() -> Result<Command, String> {
        relay_command(&relay_script())
    }

    fn wait_for_exit(starter: &RelayStarter) {
        let state = starter.lifecycle.state.lock().unwrap();
        let (_state, result) = starter
            .lifecycle
            .changed
            .wait_timeout_while(state, SHUTDOWN_TIMEOUT, |state| {
                !matches!(state.sidecar, Sidecar::Exited(_))
            })
            .unwrap();
        assert!(!result.timed_out(), "desktop relay was not reaped");
    }

    fn assert_exited(starter: &RelayStarter, code: i32) {
        let state = starter.lifecycle.state.lock().unwrap();
        assert!(
            matches!(&state.sidecar, Sidecar::Exited(Ok(status)) if status.code() == Some(code)),
            "desktop relay did not exit with code {code}"
        );
    }

    fn probe_server(response: Option<&'static str>) -> (u16, std::thread::JoinHandle<()>) {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let worker = std::thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            if let Some(response) = response {
                let mut request = String::new();
                let mut reader = BufReader::new(&mut socket);
                while reader.read_line(&mut request).unwrap() != 0 && !request.ends_with("\r\n\r\n") {}
                socket.write_all(response.as_bytes()).unwrap();
            } else {
                std::thread::sleep(Duration::from_millis(600));
            }
        });
        (port, worker)
    }

    #[tokio::test]
    async fn no_listener_is_reported_separately() {
        let port = available_port();
        assert_eq!(ready(port).await, Probe::NoListener);
    }

    #[tokio::test]
    async fn incompatible_responders_are_never_borrowed_or_replaced() {
        for response in [
            "HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n{\"ok\":true,\"service\":\"voxel-studio-relay\"}",
            "HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n{\"ok\":true,\"service\":\"voxel-studio-relay\",\"protocol\":2,\"mode\":\"local\",\"surface\":\"web\",\"accepting\":true}",
            "HTTP/1.1 302 Found\r\nLocation: /health\r\nContent-Length: 0\r\n\r\n",
        ] {
            let (port, responder) = probe_server(Some(response));
            let failure = RelayStarter::default()
                .ensure(port, || panic!("spawn on an incompatible listener"))
                .await
                .unwrap_err();
            assert!(failure.contains("不兼容"), "{failure}");
            responder.join().unwrap();
        }
    }

    #[tokio::test]
    async fn draining_is_retried_before_owning_the_released_port() {
        const DRAINING: &str = "HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n{\"ok\":true,\"service\":\"voxel-studio-relay\",\"protocol\":2,\"mode\":\"local\",\"surface\":\"standalone\",\"accepting\":false}";
        let (port, responder) = probe_server(Some(DRAINING));
        assert_eq!(ready(port).await, Probe::Draining);
        responder.join().unwrap();

        let (port, responder) = probe_server(Some(DRAINING));
        let starter = RelayStarter::default();
        starter.ensure(port, test_relay_command).await.unwrap();
        responder.join().unwrap();
        starter.shutdown();
        assert_exited(&starter, 0);
    }

    #[tokio::test]
    async fn an_unresponsive_listener_does_not_trigger_spawn() {
        let (port, responder) = probe_server(None);
        let failure = RelayStarter::default()
            .ensure(port, || panic!("spawn after an HTTP timeout"))
            .await
            .unwrap_err();
        assert!(failure.contains("超时"), "{failure}");
        responder.join().unwrap();
    }

    #[tokio::test]
    async fn a_killed_sidecar_is_replaced_on_the_same_port() {
        let starter = RelayStarter::default();
        let port = available_port();
        let root = tempfile::tempdir().unwrap();
        let pid_file = root.path().join("pid");
        starter.ensure(port, || {
            let command = test_relay_command()?;
            let before_entry = "import { writeFileSync } from 'node:fs'; writeFileSync(process.env.VOXEL_TEST_PID_FILE, String(process.pid));";
            let mut recorded = Command::new(command.get_program());
            recorded
                .args(["--import", &format!("data:text/javascript,{before_entry}")])
                .args(command.get_args())
                .current_dir(command.get_current_dir().unwrap())
                .env_remove("NODE_OPTIONS")
                .env("VOXEL_TEST_PID_FILE", &pid_file);
            Ok(recorded)
        }).await.unwrap();
        let pid = std::fs::read_to_string(pid_file).unwrap();
        assert!(Command::new(node_path().unwrap())
            .args(["-e", "process.kill(Number(process.argv[1]))", &pid])
            .status().unwrap().success());
        wait_for_exit(&starter);
        starter.ensure(port, test_relay_command).await.unwrap();
        starter.shutdown();
        assert_exited(&starter, 0);
    }


    #[tokio::test]
    async fn concurrent_ensure_spawns_once() {
        let starter = RelayStarter::default();
        let port = available_port();
        let mut starts = 0;
        let mut other_starts = 0;
        let (first, second) = tokio::join!(
            starter.ensure(port, || {
                starts += 1;
                test_relay_command()
            }),
            starter.ensure(port, || {
                other_starts += 1;
                test_relay_command()
            }),
        );
        first.unwrap();
        second.unwrap();
        assert_eq!(starts + other_starts, 1);
        starter.shutdown();
    }

    #[tokio::test]
    async fn shutdown_closes_stdin_and_reaps_clean_exit() {
        let starter = RelayStarter::default();
        let port = available_port();
        starter.ensure(port, test_relay_command).await.unwrap();
        {
            let state = starter.lifecycle.state.lock().unwrap();
            assert!(matches!(state.sidecar, Sidecar::Running { .. }));
        }
        starter.shutdown();
        assert_exited(&starter, 0);
        assert_eq!(
            starter
                .ensure(port, || panic!("spawn during shutdown"))
                .await,
            Err(SHUTTING_DOWN.into())
        );
    }

    #[tokio::test]
    async fn parent_eof_wakes_an_active_poll_and_releases_the_port() {
        let starter = RelayStarter::default();
        let port = available_port();
        starter.ensure(port, test_relay_command).await.unwrap();
        let base = format!("http://127.0.0.1:{port}");
        let client = reqwest::Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(3))
            .build()
            .unwrap();
        let lease = "87654321-abcd-4321-1234-0123456789ab";
        let post = |path: &str, body: serde_json::Value| {
            client.post(format!("{base}/studio/{path}"))
                .header("Origin", "http://127.0.0.1:5173")
                .json(&body)
                .send()
        };
        let connect = post("connect", serde_json::json!({
            "lease": lease, "protocol": 2, "expectedMode": "local",
            "sessionId": "fixture", "projectId": "fixture", "projectTitle": "Fixture"
        })).await.unwrap();
        assert_eq!(connect.status(), reqwest::StatusCode::CREATED);
        let poll = || post("poll", serde_json::json!({ "lease": lease }));
        assert_eq!(poll().await.unwrap().status(), reqwest::StatusCode::OK);
        let (mut first, mut second) = (Box::pin(poll()), Box::pin(poll()));
        let (conflict, held) = tokio::select! {
            response = &mut first => (response, second),
            response = &mut second => (response, first),
        };
        assert_eq!(conflict.unwrap().status(), reqwest::StatusCode::CONFLICT);
        let started = Instant::now();
        starter.shutdown();
        assert_eq!(held.await.unwrap().status(), reqwest::StatusCode::GONE);
        assert!(started.elapsed() < Duration::from_millis(1_400));
        assert_exited(&starter, 0);
        assert_eq!(ready(port).await, Probe::NoListener);
    }

    #[tokio::test]
    async fn dropping_the_parent_writer_releases_the_listener() {
        let starter = RelayStarter::default();
        let port = available_port();
        starter.ensure(port, test_relay_command).await.unwrap();
        // Dropping the host's last handle closes the pipe without running shutdown.
        drop(starter);
        let deadline = Instant::now() + SHUTDOWN_TIMEOUT;
        while ready(port).await != Probe::NoListener {
            assert!(Instant::now() < deadline, "relay did not exit after EOF");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    #[tokio::test]
    async fn shutdown_preserves_borrowed_relay() {
        let owner = RelayStarter::default();
        let borrower = RelayStarter::default();
        let port = available_port();
        owner.ensure(port, test_relay_command).await.unwrap();
        borrower
            .ensure(port, || panic!("spawn with a healthy external relay"))
            .await
            .unwrap();
        borrower.shutdown();
        assert_eq!(ready(port).await, Probe::Ready);
        owner.shutdown();
        assert_exited(&owner, 0);
    }

    #[tokio::test]
    async fn bind_race_borrows_the_port_winner() {
        let owner = RelayStarter::default();
        let borrower = RelayStarter::default();
        let port = available_port();
        borrower
            .ensure(port, || {
                // Bind after the borrower's initial health check and before its spawn.
                let listening = owner.spawn(test_relay_command()?, port)?;
                std::thread::spawn(move || listening.blocking_recv())
                    .join()
                    .unwrap()
                    .unwrap()
                    .unwrap();
                test_relay_command()
            })
            .await
            .unwrap();
        borrower.shutdown();
        assert!(matches!(
            borrower.lifecycle.state.lock().unwrap().sidecar,
            Sidecar::Idle
        ));
        assert_eq!(ready(port).await, Probe::Ready);
        owner.shutdown();
        assert_exited(&owner, 0);
    }

    #[tokio::test]
    async fn startup_timeout_reaps_an_unconfirmed_child_that_ignores_eof() {
        let starter = RelayStarter {
            startup_timeout: Duration::from_secs(1),
            ..RelayStarter::default()
        };
        let port = available_port();
        let directory = tempfile::tempdir().unwrap();
        let bound = directory.path().join("bound");
        let started = Instant::now();
        let failure = starter
            .ensure(port, || {
                let mut command = Command::new(node_path().unwrap());
                command
                    .env_remove("NODE_OPTIONS")
                    .arg("-e")
                    .arg(
                        r#"
                    const { createServer } = require('node:net');
                    const { writeFileSync } = require('node:fs');
                    createServer(socket => socket.destroy())
                        .listen(Number(process.env.VOXEL_RELAY_PORT), '127.0.0.1', () => {
                            writeFileSync(process.argv[1], 'bound');
                        });
                "#,
                    )
                    .arg(&bound);
                Ok(command)
            })
            .await
            .unwrap_err();
        assert!(bound.is_file(), "the candidate should have bound the port");
        assert!(failure.contains("等待中继监听确认失败"), "{failure}");
        assert!(started.elapsed() < STARTUP_TIMEOUT + HEALTH_CONNECT_TIMEOUT * 2);
        assert!(matches!(
            starter.lifecycle.state.lock().unwrap().sidecar,
            Sidecar::Idle
        ));
        starter.ensure(port, test_relay_command).await.unwrap();
        starter.shutdown();
        assert_exited(&starter, 0);
    }

    #[tokio::test]
    async fn unexpected_exit_is_reaped_and_manual_ensure_recovers() {
        let starter = RelayStarter::default();
        let port = available_port();
        starter.ensure(port, || {
            let mut command = Command::new(node_path().expect("install Node.js to test the desktop relay"));
            command.env_remove("NODE_OPTIONS").arg("-e").arg(r#"
                const { pathToFileURL } = require('node:url');
                import(pathToFileURL(process.argv[1]).href).then(({ createRelay }) => {
                    const relay = createRelay({ port: Number(process.env.VOXEL_RELAY_PORT), parentStdin: process.stdin });
                    process.stdin.once('data', () => process.exit(23));
                    relay.server.once('listening', () => console.log(`Archivox MCP listening at ${relay.base}/mcp`));
                    relay.listen();
                });
            "#).arg(relay_script());
            Ok(command)
        }).await.unwrap();
        {
            let mut state = starter.lifecycle.state.lock().unwrap();
            let Sidecar::Running { _stdin: stdin } = &mut state.sidecar else {
                panic!("expected a listening child");
            };
            stdin.write_all(b"exit\n").unwrap();
        }
        wait_for_exit(&starter);
        assert_exited(&starter, 23);
        assert_eq!(ready(port).await, Probe::NoListener);
        starter.ensure(port, test_relay_command).await.unwrap();
        starter.shutdown();
        assert_exited(&starter, 0);
    }
}

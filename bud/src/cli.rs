//! Local, single-request CLI. The socket path is discovery, never authority.
use std::fs::{self, DirBuilder, Permissions};
use std::io::{self, Write};
use std::os::unix::fs::{DirBuilderExt, FileTypeExt, MetadataExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use anyhow::{ensure, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{UnixListener, UnixStream};
use tokio::sync::Semaphore;
use tokio::time::timeout;

use crate::terminal::TerminalManager;

pub const SOCKET_ENV: &str = "BUD_CLI_SOCKET";
const MAX_FRAME: usize = 4096;

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Request {
    version: u8,
    operation: String,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Context {
    machine: String,
    terminal: String,
    available: bool,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Response {
    version: u8,
    request_id: Option<String>,
    result: Option<Context>,
    code: Option<String>,
}

impl Response {
    pub(crate) fn error(code: &str) -> Self {
        Self {
            version: 1,
            request_id: None,
            result: None,
            code: Some(code.into()),
        }
    }

    pub(crate) fn from_service(frame: &Value) -> Self {
        let mut reply = Self::error("UNAVAILABLE");
        reply.request_id = frame["request_id"].as_str().map(String::from);
        if frame["code"] == "DENIED" {
            reply.code = Some("DENIED".into());
        } else if frame["code"] == "OK" {
            if let Ok(result) = serde_json::from_value::<Context>(frame["result"].clone()) {
                reply.result = Some(result);
                reply.code = None;
            }
        }
        reply
    }
}

async fn read_frame<T: serde::de::DeserializeOwned>(stream: &mut UnixStream) -> Result<T> {
    let size = stream.read_u32().await? as usize;
    ensure!((1..=MAX_FRAME).contains(&size));
    let mut bytes = vec![0; size];
    stream.read_exact(&mut bytes).await?;
    Ok(serde_json::from_slice(&bytes)?)
}

async fn write_frame(stream: &mut UnixStream, data: &impl Serialize) -> Result<()> {
    let bytes = serde_json::to_vec(data)?;
    ensure!(bytes.len() <= MAX_FRAME);
    stream.write_u32(bytes.len() as u32).await?;
    stream.write_all(&bytes).await?;
    Ok(())
}

async fn query() -> Result<Response> {
    let path = std::env::var_os(SOCKET_ENV).ok_or_else(|| anyhow::anyhow!("no socket"))?;
    let mut stream = UnixStream::connect(path).await?;
    ensure!(stream.peer_cred()?.uid() == nix::unistd::geteuid().as_raw());
    write_frame(
        &mut stream,
        &Request {
            version: 1,
            operation: "context".into(),
        },
    )
    .await?;
    let response: Response = read_frame(&mut stream).await?;
    ensure!(response.version == 1);
    Ok(response)
}

pub async fn context(as_json: bool) -> i32 {
    let response = match timeout(Duration::from_secs(10), query()).await {
        Ok(Ok(response)) => response,
        _ => Response::error("UNAVAILABLE"),
    };
    if let (Some(result), None) = (response.result, &response.code) {
        let line = if as_json {
            json!(result).to_string()
        } else {
            format!(
                "{} ({})",
                result.machine.escape_default(),
                result.terminal.escape_default()
            )
        };
        return if writeln!(io::stdout().lock(), "{line}").is_ok() {
            0
        } else {
            1
        };
    }
    let (exit, code, next) = match response.code.as_deref() {
        Some("DENIED") => (
            3,
            "DENIED",
            "Use a live Bud terminal with a current machine grant.",
        ),
        _ => (
            4,
            "UNAVAILABLE",
            "Check the daemon connection and CLI version, or open a new Bud terminal.",
        ),
    };
    if as_json {
        eprintln!(
            "{}",
            json!({"code":code, "next":next, "request_id":response.request_id})
        );
    } else {
        eprintln!("{code}: {next}");
    }
    exit
}

// PID alone can be reused. Compare the process birth time across every await
// and require the same kernel session as the live holder child.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) struct Peer {
    pid: i32,
    pub(crate) session: i32,
    birth: u128,
}

impl Peer {
    fn read(pid: i32) -> Option<Self> {
        if pid <= 1 {
            return None;
        }
        let birth = birth_time(pid)?;
        // SAFETY: getsid only queries the kernel for this positive PID.
        let session = unsafe { libc::getsid(pid) };
        (session > 1 && birth_time(pid) == Some(birth)).then_some(Self {
            pid,
            session,
            birth,
        })
    }

    pub(crate) fn live(self) -> bool {
        Self::read(self.pid) == Some(self)
    }
}

#[cfg(target_os = "macos")]
fn birth_time(pid: i32) -> Option<u128> {
    let mut info = std::mem::MaybeUninit::<libc::proc_bsdinfo>::uninit();
    let len = std::mem::size_of::<libc::proc_bsdinfo>() as i32;
    // SAFETY: PROC_PIDTBSDINFO writes this exact struct on a full return.
    unsafe {
        if libc::proc_pidinfo(
            pid,
            libc::PROC_PIDTBSDINFO,
            0,
            info.as_mut_ptr().cast(),
            len,
        ) != len
        {
            return None;
        }
        let info = info.assume_init();
        Some(info.pbi_start_tvsec as u128 * 1_000_000 + info.pbi_start_tvusec as u128)
    }
}

#[cfg(target_os = "linux")]
fn birth_time(pid: i32) -> Option<u128> {
    // comm (field 2) may contain ')' and spaces. starttime is field 22.
    let stat = fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    stat.rsplit_once(')')?
        .1
        .split_whitespace()
        .nth(19)?
        .parse()
        .ok()
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
fn birth_time(_: i32) -> Option<u128> {
    None
}

pub(crate) fn socket_path(base: &Path) -> Result<PathBuf> {
    let path = std::path::absolute(base)?.join(".cli").join("v1.sock");
    ensure!(
        path.to_str().is_some_and(|p| !p.contains(':')),
        "invalid CLI search path"
    );
    Ok(path)
}

pub struct Listener {
    task: tokio::task::JoinHandle<()>,
    manager: TerminalManager,
    path: PathBuf,
    inode: u64,
}

impl Listener {
    pub async fn start(manager: TerminalManager) -> Result<Self> {
        ensure!(manager.config.enabled && cfg!(any(target_os = "macos", target_os = "linux")));
        let path = socket_path(&manager.config.term_base_dir)?;
        let dir = path.parent().unwrap();
        DirBuilder::new().mode(0o700).recursive(true).create(dir)?;
        let uid = nix::unistd::geteuid().as_raw();
        let meta = fs::symlink_metadata(dir)?;
        ensure!(meta.is_dir() && meta.uid() == uid && meta.mode() & 0o077 == 0);
        if let Ok(meta) = fs::symlink_metadata(&path) {
            ensure!(meta.file_type().is_socket() && meta.uid() == uid);
            // The daemon already holds the installation lock. Only unlink a
            // positively refused socket, never a live or inaccessible endpoint.
            let probe = timeout(Duration::from_secs(1), UnixStream::connect(&path)).await?;
            ensure!(
                matches!(probe, Err(ref err) if err.kind() == io::ErrorKind::ConnectionRefused)
            );
            fs::remove_file(&path)?;
        }
        // Keep the lookup stable for reattached shells across daemon upgrades.
        // Only expose this one executable on the shell's search path.
        let bin = dir.join("bin");
        DirBuilder::new().mode(0o700).recursive(true).create(&bin)?;
        let meta = fs::symlink_metadata(&bin)?;
        ensure!(meta.is_dir() && meta.uid() == uid && meta.mode() & 0o077 == 0);
        let link = bin.join("bud");
        if let Ok(meta) = fs::symlink_metadata(&link) {
            ensure!(meta.file_type().is_symlink() && meta.uid() == uid);
        }
        let tmp = bin.join(crate::util::new_message_id());
        std::os::unix::fs::symlink(fs::canonicalize(&manager.config.launcher_program)?, &tmp)?;
        fs::rename(tmp, link)?;
        let listener = UnixListener::bind(&path)?;
        fs::set_permissions(&path, Permissions::from_mode(0o600))?;
        let inode = fs::symlink_metadata(&path)?.ino();
        let daemon = manager.clone();
        let slots = Arc::new(Semaphore::new(32));
        let task = tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    tokio::time::sleep(Duration::from_millis(100)).await;
                    continue;
                };
                let Ok(slot) = slots.clone().try_acquire_owned() else {
                    continue;
                };
                let daemon = daemon.clone();
                tokio::spawn(async move {
                    let _slot = slot;
                    let _ = timeout(Duration::from_secs(9), async {
                        let cred = stream.peer_cred()?;
                        let peer = cred.pid().and_then(Peer::read);
                        let request: Request =
                            timeout(Duration::from_secs(1), read_frame(&mut stream)).await??;
                        ensure!(request.version == 1 && request.operation == "context");
                        let response = match peer {
                            Some(peer) if cred.uid() == uid && peer.live() => {
                                daemon.cli_context(peer, &mut stream).await
                            }
                            _ => Response::error("DENIED"),
                        };
                        write_frame(&mut stream, &response).await
                    })
                    .await;
                });
            }
        });
        manager.enable_cli(true);
        Ok(Self {
            task,
            manager,
            path,
            inode,
        })
    }
}

impl Drop for Listener {
    fn drop(&mut self) {
        self.manager.enable_cli(false);
        self.task.abort();
        if fs::symlink_metadata(&self.path).is_ok_and(|m| m.ino() == self.inode) {
            let _ = fs::remove_file(&self.path);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn discovery_survives_a_change_of_working_directory() {
        let path = socket_path(Path::new("my bud/term")).unwrap();
        assert!(path.is_absolute());
        assert!(path.ends_with("my bud/term/.cli/v1.sock"));
        assert!(socket_path(Path::new("/tmp/a:b")).is_err());
    }
}

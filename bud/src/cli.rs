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

pub(crate) const VERSION: u8 = 13;
pub const SOCKET_ENV: &str = "BUD_CLI_SOCKET";
// JSON escaping can expand each source byte to six ASCII characters.
const MAX_REQUEST: usize = 400 * 1024;
pub(crate) const MAX_RESPONSE: usize = 256 * 1024;
use crate::cli_web_view::WebOutput;

#[derive(Deserialize, Serialize)]
#[serde(untagged)]
pub(crate) enum Args {
    Web(crate::cli_web_view::Args),
    Contacts(crate::cli_contacts::Args),
    Browser(crate::cli_browser::Cell),
    Handoff(crate::cli_browser::Handoff),
    Data(Value),
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Request {
    version: u8,
    pub operation: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_request_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub args: Option<Args>,
}

pub(crate) fn request_id(id: &str) -> std::result::Result<String, String> {
    if id.len() == 26
        && id
            .bytes()
            .all(|c| b"0123456789ABCDEFGHJKMNPQRSTVWXYZ".contains(&c))
    {
        Ok(id.to_string())
    } else {
        Err("Expected a Bud request ID".into())
    }
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(untagged)]
enum Output {
    Data(crate::cli_contacts::Output),
    Context(Context),
    Receipt(Receipt),
    Browser(crate::cli_browser::BrowserOutput),
    WebView(WebOutput),
    Integration(crate::cli_integrations::Output),
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Receipt {
    request_id: String,
    operation: String,
    state: String,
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
    result: Option<Output>,
    code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    head: Option<String>,
}

impl Response {
    pub(crate) fn error(code: &str) -> Self {
        Self {
            version: VERSION,
            request_id: None,
            result: None,
            code: Some(code.into()),
            head: None,
        }
    }

    pub(crate) fn pending_ack(&self) -> bool {
        self.code.as_deref() == Some("PENDING") && self.result.is_none()
    }

    pub(crate) fn interrupted(id: String) -> Self {
        Self {
            request_id: Some(id),
            ..Self::error("UNKNOWN")
        }
    }

    pub(crate) fn from_service(frame: &Value) -> Self {
        let mut reply = Self::error("UNAVAILABLE");
        reply.request_id = frame["request_id"].as_str().map(String::from);
        if matches!(
            frame["code"].as_str(),
            Some(
                "NO_WORK"
                    | "ALREADY_ALLOWED"
                    | "DENIED"
                    | "PENDING"
                    | "UNKNOWN"
                    | "browser_invalid_arguments"
            )
        ) {
            reply.code = frame["code"].as_str().map(String::from);
        } else if let Some(code) = frame["code"].as_str().filter(|code| {
            crate::cli_content::error(code)
                || crate::cli_integrations::error(code).is_some()
                || crate::cli_data::error(code).is_some()
                || crate::cli_web_view::error(code).is_some()
                || crate::cli_contacts::error(code).is_some()
        }) {
            reply.code = Some(code.to_owned());
            if code == "stale_parent" {
                reply.head = frame["head"].as_str().map(String::from);
            }
        } else if frame["code"] == "OK" {
            if let Ok(result) = serde_json::from_value::<Output>(frame["result"].clone()) {
                reply.result = Some(result);
                reply.code = None;
            }
        }
        reply
    }
}

// The publisher records the daemon-issued ID before acknowledging dispatch.
// If the socket is lost after that point, the ID can recover the receipt.
pub(crate) async fn confirm_publish(stream: &mut UnixStream, id: &str) -> Result<()> {
    write_frame(stream, &json!({"version":VERSION,"request_id":id}), 256).await?;
    ensure!(timeout(Duration::from_secs(2), stream.read_u8()).await?? == 1);
    Ok(())
}

pub(crate) async fn read_frame<T: serde::de::DeserializeOwned>(
    stream: &mut UnixStream,
    limit: usize,
) -> Result<(T, usize)> {
    let size = stream.read_u32().await? as usize;
    ensure!((1..=limit).contains(&size));
    let mut bytes = vec![0; size];
    stream.read_exact(&mut bytes).await?;
    Ok((serde_json::from_slice(&bytes)?, size))
}

pub(crate) async fn write_frame(
    stream: &mut UnixStream,
    data: &impl Serialize,
    limit: usize,
) -> Result<()> {
    let bytes = serde_json::to_vec(data)?;
    ensure!(bytes.len() <= limit);
    stream.write_u32(bytes.len() as u32).await?;
    stream.write_all(&bytes).await?;
    Ok(())
}

pub(crate) async fn connect() -> Result<UnixStream> {
    let path = std::env::var_os(SOCKET_ENV).ok_or_else(|| anyhow::anyhow!("no socket"))?;
    let stream = UnixStream::connect(path).await?;
    ensure!(stream.peer_cred()?.uid() == nix::unistd::geteuid().as_raw());
    Ok(stream)
}

async fn query(request: &Request) -> Result<Response> {
    let mut stream = connect().await?;
    write_frame(&mut stream, request, MAX_REQUEST).await?;
    let (response, _): (Response, _) = read_frame(&mut stream, MAX_RESPONSE).await?;
    ensure!(response.version == VERSION);
    Ok(response)
}

pub async fn run(command: crate::config::BudCommand) -> i32 {
    use crate::config::BudCommand;
    let (as_json, operation, target, args) = match command {
        BudCommand::Web { json, command } => match command.arguments() {
            Some((op, args)) => (json, op, None, Some(Args::Data(args))),
            None => return report(json, Response::error("invalid_input")),
        },
        BudCommand::Content { command, json } => {
            return crate::cli_content::run(command, json).await
        }
        BudCommand::Thread {
            json,
            file,
            command,
        } => match command.arguments(file) {
            Some((op, args)) => (json, op, None, Some(Args::Data(args))),
            None => return report(json, Response::error("invalid_thread")),
        },
        BudCommand::Automation {
            json,
            file,
            command,
        } => match command.arguments(file) {
            Some((op, args)) => (json, op, None, Some(Args::Data(args))),
            None => return report(json, Response::error("invalid_automation")),
        },
        BudCommand::Google {
            json,
            file,
            command,
        } => match command.arguments(file) {
            Some((op, args)) => (json, op, None, Some(Args::Data(args))),
            None => return report(json, Response::error("invalid_input")),
        },
        BudCommand::Source { json, command } => {
            let args = command.arguments();
            if !crate::cli_app::valid("source.request", &args) {
                return report(json, Response::error("data_invalid_arguments"));
            }
            (json, "source.request", None, Some(Args::Data(args)))
        }
        BudCommand::App {
            json,
            installation,
            file,
            command,
        } => match crate::cli_app::run(command, installation, file, json).await {
            Ok(Some(args)) => (json, "app.request", None, Some(Args::Data(args))),
            Ok(None) => return 0,
            Err(exit) => return exit,
        },
        BudCommand::Context { json } => (json, "context", None, None),
        BudCommand::Receipt { json, request_id } => (json, "receipt", Some(request_id), None),
        BudCommand::Health {
            json,
            command,
            file,
        } => match command.arguments(file) {
            Some((op, args)) => (json, op, None, Some(Args::Data(args))),
            None => return report(json, Response::error("data_invalid_arguments")),
        },
        BudCommand::Location {
            json,
            command,
            file,
        } => match command.arguments(file) {
            Some((op, args)) => (json, op, None, Some(Args::Data(args))),
            None => return report(json, Response::error("data_invalid_arguments")),
        },
        BudCommand::Places {
            json,
            command,
            file,
        } => match command.arguments(file) {
            Some((op, args)) => (json, op, None, Some(Args::Data(args))),
            None => return report(json, Response::error("data_invalid_arguments")),
        },
        BudCommand::Contacts {
            json,
            command,
            file,
        } => match command.arguments(file) {
            Some((name, args)) => (json, name, None, Some(Args::Contacts(args))),
            None => return report(json, Response::error("contacts_invalid_arguments")),
        },
        BudCommand::WebView { json, command } => match command.arguments() {
            Some((name, args)) => (json, name, None, Some(Args::Web(args))),
            None => return report(json, Response::error("invalid_web_view")),
        },
        BudCommand::Browser(crate::config::BrowserCommand::Handoff(help)) => {
            if !help.valid() {
                return report(help.json, Response::error("invalid_reason"));
            }
            (
                help.json,
                "browser.handoff",
                None,
                Some(Args::Handoff(help)),
            )
        }
        BudCommand::Browser(crate::config::BrowserCommand::Exec(exec)) => {
            let json = exec.json;
            match exec.cell() {
                Ok(cell) => (json, "browser.exec", None, Some(Args::Browser(cell))),
                Err(_) => return report(json, Response::error("browser_invalid_arguments")),
            }
        }
        _ => unreachable!(),
    };
    let request = Request {
        version: VERSION,
        operation: operation.to_owned(),
        target_request_id: target,
        args,
    };
    let response = match timeout(
        Duration::from_secs(
            if operation.starts_with("browser.")
                || operation.starts_with("google.")
                || operation.starts_with("web.")
            {
                72
            } else if matches!(operation, "places.nearby" | "places.details") {
                27
            } else {
                10
            },
        ),
        query(&request),
    )
    .await
    {
        Ok(Ok(response)) => response,
        _ => Response::error("UNAVAILABLE"),
    };
    if let (Some(result), None) = (&response.result, &response.code) {
        let line = match result {
            Output::Context(ctx) if operation == "context" => {
                if as_json {
                    let mut value = json!(ctx);
                    value["request_id"] = json!(response.request_id);
                    value.to_string()
                } else {
                    format!(
                        "{} ({})",
                        ctx.machine.escape_default(),
                        ctx.terminal.escape_default()
                    )
                }
            }
            Output::Receipt(row) if request.target_request_id.as_ref() == Some(&row.request_id) => {
                if as_json {
                    json!(row).to_string()
                } else {
                    format!(
                        "{} {} {}",
                        row.request_id,
                        row.operation.escape_default(),
                        row.state.escape_default()
                    )
                }
            }
            Output::Browser(cell) if operation == "browser.exec" => {
                if let Some(id) = &response.request_id {
                    return cell.render(as_json, id);
                }
                return report(as_json, Response::error("UNAVAILABLE"));
            }
            Output::Integration(output) => {
                let Some(line) = response
                    .request_id
                    .as_deref()
                    .and_then(|id| output.render(operation, as_json, id))
                else {
                    return report(as_json, Response::error("UNAVAILABLE"));
                };
                line
            }
            Output::Data(output) => {
                let Some(line) = response
                    .request_id
                    .as_deref()
                    .and_then(|id| output.render(operation, as_json, id))
                else {
                    return report(as_json, Response::error("UNAVAILABLE"));
                };
                line
            }
            Output::WebView(view) => {
                let Some(line) = response
                    .request_id
                    .as_deref()
                    .and_then(|id| view.render(operation, as_json, id))
                else {
                    return report(as_json, Response::error("UNAVAILABLE"));
                };
                line
            }
            _ => return report(as_json, Response::error("UNAVAILABLE")),
        };
        return if writeln!(io::stdout().lock(), "{line}").is_ok() {
            0
        } else {
            1
        };
    }
    if operation == "thread.wait" && response.pending_ack() {
        let line = if as_json {
            json!({"ok":true,"kind":"thread","operation":"wait","status":"waiting","request_id":response.request_id}).to_string()
        } else {
            "Waiting. Results will arrive in this thread after the turn ends.".to_owned()
        };
        return if writeln!(io::stdout().lock(), "{line}").is_ok() {
            0
        } else {
            1
        };
    }
    if operation == "automation.request-existing-contacts"
        && response.code.as_deref() == Some("NO_WORK")
    {
        println!(
            "{}",
            if as_json {
                r#"{"outcome":"no_work","member_count":0}"#
            } else {
                "No eligible contacts. No review or work created."
            }
        );
        return 0;
    }
    if operation == "source.request" && response.code.as_deref() == Some("ALREADY_ALLOWED") {
        println!(
            "{}",
            if as_json {
                r#"{"status":"already_allowed"}"#
            } else {
                "Already allowed"
            }
        );
        return 0;
    }
    report_for(as_json, response, operation)
}

fn report(as_json: bool, response: Response) -> i32 {
    report_for(as_json, response, "")
}

fn report_for(as_json: bool, response: Response, operation: &str) -> i32 {
    let (exit, code, next) = match response.code.as_deref() {
        Some("browser_invalid_arguments") => (2, "browser_invalid_arguments","Use --file PATH or --file - with a nonempty UTF-8 cell up to 64 KiB and a short summary."),
        Some("invalid_reason") => (2, "invalid_reason", "Supply a nonempty --reason of at most 500 characters."),
        Some("PENDING") if operation.starts_with("google.") => (5, "PENDING", "Stop. After owner review in Settings use bud google resume with the original request ID in this turn."),
        Some("UNKNOWN") if operation.starts_with("google.") => (6, "UNKNOWN", "Check the original receipt and reconcile with the owner. Never repeat a change automatically."),
        Some("PENDING") => (5, "PENDING", "Stop the script. Bud resumes separately after the owner responds."),
        Some("UNKNOWN") => (6, "UNKNOWN", "Check bud receipt before retrying."),
        Some("DENIED") if operation.starts_with("automation.") => (3, "DENIED", "Check the human turn, rule version, machine and owner permissions."),
        Some("DENIED") => (
            3,
            "DENIED",
            "Use a live Bud terminal with a current machine grant.",
        ),
        Some(code) if crate::cli_integrations::error(code).is_some() => {
            let (exit,next)=crate::cli_integrations::error(code).unwrap();
            (exit,code,next)
        }
        Some(code) if crate::cli_data::error(code).is_some() => {
            let (exit,next) = crate::cli_data::error(code).unwrap();
            (exit,code,next)
        }
        Some(code) if crate::cli_contacts::error(code).is_some() => {
            let (exit, next) = crate::cli_contacts::error(code).unwrap();
            (exit, code, next)
        }
        Some(code) if crate::cli_web_view::error(code).is_some() => {
            let (exit, next) = crate::cli_web_view::error(code).unwrap();
            (exit, code, next)
        }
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
        eprintln!(
            "{code}: {next} {}",
            response.request_id.as_deref().unwrap_or_default()
        );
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

pub(crate) fn shell_generation(pid: i32) -> Option<String> {
    use sha2::{Digest, Sha256};
    let process = Peer::read(pid)?;
    if process.session != pid {
        return None;
    }
    Some(format!(
        "{:x}",
        Sha256::digest(format!("{pid}:{}", process.birth))
    ))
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
                // Snapshot on accept, before scheduling or reading local input.
                let peer = stream
                    .peer_cred()
                    .ok()
                    .filter(|c| c.uid() == uid)
                    .and_then(|c| c.pid())
                    .and_then(Peer::read);
                let snapshot = peer.map(|p| daemon.cli_snapshot(p));
                let daemon = daemon.clone();
                tokio::spawn(async move {
                    let _slot = slot;
                    let _ = timeout(Duration::from_secs(70), async {
                        let (request, size): (Request, _) = timeout(
                            Duration::from_secs(1),
                            read_frame(&mut stream, crate::cli_content::MAX_REQUEST),
                        )
                        .await??;
                        ensure!(request.version == VERSION);
                        ensure!(size <= MAX_REQUEST || request.operation == "content.publish");
                        ensure!(
                            request.operation == "browser.exec"
                                || request.operation == "content.publish"
                                || ((request.operation.starts_with("web.")
                                    || request.operation.starts_with("thread.")
                                    || request.operation.starts_with("automation.")
                                    || request.operation.starts_with("google."))
                                    && serde_json::to_vec(&request)?.len() <= 62464)
                                || (request.operation == "app.request"
                                    && serde_json::to_vec(&request)?.len() <= 16384)
                                || serde_json::to_vec(&request)?.len() <= 4096
                        );
                        match (
                            request.operation.as_str(),
                            request.target_request_id.as_deref(),
                            &request.args,
                        ) {
                            (op @ ("content.read" | "content.publish"), None, Some(args))
                                if crate::cli_content::valid(op, json!(args)) => {}
                            (op @ ("app.request" | "source.request"), None, Some(args))
                                if crate::cli_app::valid(op, &json!(args)) => {}
                            (op, None, Some(args))
                                if crate::cli_integrations::valid(op, &json!(args)) => {}
                            ("context", None, None) => {}
                            ("receipt", Some(id), None) if request_id(id).is_ok() => {}
                            // Empty objects and cursor fields overlap other untagged argument types.
                            (op, None, Some(args))
                                if (op.starts_with("health.")
                                    || op.starts_with("location.")
                                    || op.starts_with("places."))
                                    && crate::cli_data::valid(op, &json!(args)) => {}
                            (op, None, Some(Args::Contacts(args))) if args.valid(op) => {}
                            (op, None, Some(Args::Web(args))) if args.valid(op) => {}
                            ("browser.exec", None, Some(Args::Browser(cell))) if cell.valid() => {}
                            ("browser.handoff", None, Some(Args::Handoff(help)))
                                if help.valid() => {}
                            _ => anyhow::bail!("invalid CLI operation"),
                        }
                        let response = match (peer, snapshot) {
                            (Some(peer), Some(Ok(snapshot))) if peer.live() => {
                                daemon
                                    .cli_request(peer, snapshot, request, &mut stream)
                                    .await
                            }
                            (_, Some(Err(code))) => Response::error(code),
                            _ => Response::error("DENIED"),
                        };
                        write_frame(&mut stream, &response, MAX_RESPONSE).await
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

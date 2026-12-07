//! Managed daemon lifecycle: platform service install and the standard-user
//! verbs (`bud start|stop|restart|status|logs`), per
//! design/managed-daemon-lifecycle.md Option A.
//!
//! Invariants:
//! - Terminal holders (`bud term-hold`) must outlive the daemon. The
//!   generated supervision directives (`KillMode=process`,
//!   `AbandonProcessGroup`) and the pidfile fallback (SIGTERM to the daemon
//!   pid only, never a process group) both encode this.
//! - `bud.env` is the single configuration home. Both service files and the
//!   pidfile fallback load it; nothing else writes daemon env.
//! - Identity is never touched by install/uninstall/start/stop.

use std::io::{Read, Seek, SeekFrom};
use std::path::PathBuf;
use std::process::Command;

use anyhow::{bail, Context, Result};

use crate::config::BudArgs;
use crate::identity::load_identity;

pub const LAUNCHD_LABEL: &str = "dev.bud.daemon";
pub const SYSTEMD_UNIT_NAME: &str = "bud.service";
const STOP_WAIT: std::time::Duration = std::time::Duration::from_secs(50);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ServiceManager {
    Launchd,
    SystemdUser,
    None,
}

impl ServiceManager {
    pub fn detect() -> Self {
        if cfg!(target_os = "macos") {
            return ServiceManager::Launchd;
        }
        if cfg!(target_os = "linux") && systemd_user_available() {
            return ServiceManager::SystemdUser;
        }
        ServiceManager::None
    }

    pub fn describe(&self) -> &'static str {
        match self {
            ServiceManager::Launchd => "launchd user agent",
            ServiceManager::SystemdUser => "systemd user service",
            ServiceManager::None => "no supported service manager",
        }
    }
}

fn systemd_user_available() -> bool {
    Command::new("systemctl")
        .args(["--user", "show-environment"])
        .output()
        .map(|out| out.status.success())
        .unwrap_or(false)
}

/// Everything the generators and verbs need, resolved once.
pub struct LifecyclePaths {
    pub base_dir: PathBuf,
    pub binary: PathBuf,
    pub env_file: PathBuf,
    pub log_dir: PathBuf,
    pub log_file: PathBuf,
    pub pid_file: PathBuf,
    pub identity_file: PathBuf,
    pub terminal_base_dir: PathBuf,
}

impl LifecyclePaths {
    pub fn resolve(args: &BudArgs) -> Result<Self> {
        let resolved = args.resolved_paths();
        let base_dir = crate::instance::canonical_path(&resolved.base_dir)?;
        // Prefer the installed binary path when it exists (the service file
        // must survive `cargo` dev binaries moving around); fall back to the
        // current executable for dev installs.
        let installed = base_dir.join("bin").join("bud");
        let binary = if installed.is_file() {
            installed
        } else {
            std::env::current_exe().context("cannot resolve current executable")?
        };
        Ok(Self {
            env_file: base_dir.join("bud.env"),
            log_dir: base_dir.join("logs"),
            log_file: base_dir.join("logs").join("daemon.log"),
            pid_file: base_dir.join("bud.pid"),
            identity_file: resolved.identity_file,
            terminal_base_dir: resolved.terminal_base_dir,
            base_dir,
            binary,
        })
    }

    pub fn launchd_label(&self) -> String {
        if self.is_default() {
            LAUNCHD_LABEL.to_string()
        } else {
            format!(
                "{LAUNCHD_LABEL}.{}",
                crate::instance::key(&self.base_dir).expect("resolved base")
            )
        }
    }

    pub fn systemd_unit_name(&self) -> String {
        if self.is_default() {
            SYSTEMD_UNIT_NAME.to_string()
        } else {
            format!(
                "bud-{}.service",
                crate::instance::key(&self.base_dir).expect("resolved base")
            )
        }
    }

    fn is_default(&self) -> bool {
        match (
            crate::instance::canonical_path(&self.base_dir),
            crate::instance::canonical_path(&home_dir().join(".bud")),
        ) {
            (Ok(base), Ok(default)) => base == default,
            _ => false,
        }
    }

    pub fn command_hint(&self, verb: &str) -> String {
        format!(
            "{} --base-dir {} {verb}",
            sh_single_quote(&self.binary.to_string_lossy()),
            sh_single_quote(&self.base_dir.to_string_lossy())
        )
    }

    /// Do not mutate a selected service file that points at other state/binary.
    pub fn verify_service(&self, manager: ServiceManager) -> Result<()> {
        if let Some(path) = self.service_file_path(manager) {
            match std::fs::read_to_string(&path) {
                Ok(content) => anyhow::ensure!(
                    service_matches(self, manager, &content),
                    "service {} belongs to a different base or executable; refusing to modify it",
                    path.display()
                ),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => return Err(error.into()),
            }
        }
        Ok(())
    }

    pub fn launchd_plist_path(&self) -> PathBuf {
        home_dir()
            .join("Library")
            .join("LaunchAgents")
            .join(format!("{}.plist", self.launchd_label()))
    }

    pub fn systemd_unit_path(&self) -> PathBuf {
        home_dir()
            .join(".config")
            .join("systemd")
            .join("user")
            .join(self.systemd_unit_name())
    }

    pub fn service_file_path(&self, manager: ServiceManager) -> Option<PathBuf> {
        match manager {
            ServiceManager::Launchd => Some(self.launchd_plist_path()),
            ServiceManager::SystemdUser => Some(self.systemd_unit_path()),
            ServiceManager::None => None,
        }
    }

    pub fn service_installed(&self, manager: ServiceManager) -> bool {
        self.service_file_path(manager)
            .map(|p| p.is_file())
            .unwrap_or(false)
    }
}

fn home_dir() -> PathBuf {
    PathBuf::from(shellexpand::tilde("~").into_owned())
}

// ---------------------------------------------------------------------------
// Service file generation (pure — fixture-tested)
// ---------------------------------------------------------------------------

/// Register Bud itself so macOS does not attribute background activity to sh.
/// The internal entrypoint loads bud.env before the daemon runtime starts.
/// Interactive scheduling is required for responsive terminal/browser work:
/// Background caused multi-second native Chrome input delays on an installed Mac.
pub fn launchd_plist(paths: &LifecyclePaths) -> String {
    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>{label}</string>
	<key>ProgramArguments</key>
	<array>
		<string>{binary}</string>
		<string>service-run</string>
		<string>{base}</string>
	</array>
	<key>RunAtLoad</key>
	<true/>
	<key>KeepAlive</key>
	<dict>
		<key>SuccessfulExit</key>
		<false/>
	</dict>
	<key>AbandonProcessGroup</key>
	<true/>
	<key>ExitTimeOut</key>
	<integer>45</integer>
	<key>ProcessType</key>
	<string>Interactive</string>
	<key>StandardOutPath</key>
	<string>{log}</string>
	<key>StandardErrorPath</key>
	<string>{log}</string>
</dict>
</plist>
"#,
        label = paths.launchd_label(),
        binary = xml_escape(&paths.binary.to_string_lossy()),
        base = xml_escape(&paths.base_dir.to_string_lossy()),
        log = xml_escape(&paths.log_file.to_string_lossy()),
    )
}

/// `KillMode=process` is load-bearing: the default (`control-group`) would
/// reap detached `bud term-hold` holders on every daemon restart.
pub fn systemd_unit(paths: &LifecyclePaths) -> String {
    format!(
        r#"[Unit]
Description=Bud daemon
After=network-online.target

[Service]
ExecStart={bin} service-run {base}
Restart=on-failure
RestartSec=2
KillMode=process
TimeoutStopSec=45
StandardOutput=append:{log}
StandardError=append:{log}

[Install]
WantedBy=default.target
"#,
        bin = systemd_quote(&paths.binary.to_string_lossy()),
        base = systemd_quote(&paths.base_dir.to_string_lossy()),
        log = paths.log_file.to_string_lossy().replace('%', "%%"),
    )
}

fn systemd_quote(value: &str) -> String {
    format!(
        "\"{}\"",
        value
            .replace('\\', "\\\\")
            .replace('"', "\\\"")
            .replace('%', "%%")
            .replace('\n', "\\n")
            .replace('$', "$$")
    )
}

fn service_matches(paths: &LifecyclePaths, manager: ServiceManager, content: &str) -> bool {
    match manager {
        ServiceManager::Launchd => {
            content.contains(&format!(
                "<string>{}</string>",
                xml_escape(&paths.binary.to_string_lossy())
            )) && content.contains(&format!(
                "<string>{}</string>",
                xml_escape(&paths.base_dir.to_string_lossy())
            ))
        }
        ServiceManager::SystemdUser => {
            let expected = format!(
                "ExecStart={} service-run {}",
                systemd_quote(&paths.binary.to_string_lossy()),
                systemd_quote(&paths.base_dir.to_string_lossy())
            );
            let legacy_bin = format!("ExecStart={} --terminal-enabled", paths.binary.display());
            let legacy_env = format!("EnvironmentFile=-{}", paths.env_file.display());
            content.lines().any(|line| line == expected)
                || (content.lines().any(|line| line == legacy_bin)
                    && content.lines().any(|line| line == legacy_env))
        }
        ServiceManager::None => false,
    }
}

fn xml_escape(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

// ---------------------------------------------------------------------------
// bud.env parsing (single-quoted KEY='value' lines, as the installer writes)
// ---------------------------------------------------------------------------

pub fn parse_env_file(content: &str) -> Vec<(String, String)> {
    let mut vars = Vec::new();
    for line in content.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let Some((key, raw)) = line.split_once('=') else {
            continue;
        };
        let key = key.trim().trim_start_matches("export ").trim();
        if key.is_empty() || !key.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
            continue;
        }
        let raw = raw.trim();
        let value = if raw.len() >= 2 && raw.starts_with('\'') && raw.ends_with('\'') {
            raw[1..raw.len() - 1].replace(r"'\''", "'")
        } else if raw.len() >= 2 && raw.starts_with('"') && raw.ends_with('"') {
            raw[1..raw.len() - 1].to_string()
        } else {
            raw.to_string()
        };
        vars.push((key.to_string(), value));
    }
    vars
}

/// Replace or append `KEY='value'` in the env file, preserving every other
/// line byte-for-byte (bud.env is the single config home; edits must be
/// surgical).
pub fn upsert_env_var(path: &std::path::Path, key: &str, value: &str) -> Result<()> {
    let quoted = format!("{key}={}", sh_single_quote(value));
    let content = match std::fs::read_to_string(path) {
        Ok(content) => content,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(error) => return Err(error).context("cannot read daemon environment"),
    };
    let mut lines: Vec<String> = Vec::new();
    let mut replaced = false;
    for line in content.lines() {
        let trimmed = line.trim_start().trim_start_matches("export ").trim_start();
        if trimmed
            .split_once('=')
            .is_some_and(|(name, _)| name.trim() == key)
        {
            if !replaced {
                lines.push(quoted.clone());
                replaced = true;
            }
        } else {
            lines.push(line.to_string());
        }
    }
    if !replaced {
        lines.push(quoted);
    }
    let mut output = lines.join("\n");
    output.push('\n');
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::write(path, output)?;
    Ok(())
}

/// Remove `KEY=...` lines; returns whether anything was removed.
pub fn remove_env_var(path: &std::path::Path, key: &str) -> Result<bool> {
    let content = match std::fs::read_to_string(path) {
        Ok(content) => content,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(err) => return Err(err.into()),
    };
    let mut removed = false;
    let lines: Vec<&str> = content
        .lines()
        .filter(|line| {
            let trimmed = line.trim_start().trim_start_matches("export ").trim_start();
            if trimmed.starts_with(&format!("{key}=")) {
                removed = true;
                false
            } else {
                true
            }
        })
        .collect();
    if removed {
        let mut output = lines.join("\n");
        output.push('\n');
        std::fs::write(path, output)?;
    }
    Ok(removed)
}

fn sh_single_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', r"'\''"))
}

fn load_env_file(paths: &LifecyclePaths) -> Vec<(String, String)> {
    std::fs::read_to_string(&paths.env_file)
        .map(|content| parse_env_file(&content))
        .unwrap_or_default()
}

/// Build the direct-launch bootstrap without mutating the process environment.
/// Called before Tokio exists; exec retains launchd's PID and supervision.
fn service_run_command(binary: &std::path::Path, base: &std::path::Path) -> Result<Command> {
    let mut command = Command::new(binary);
    command
        .arg("--base-dir")
        .arg(base)
        .args(["--terminal-enabled", "run"]);
    for (key, _) in std::env::vars_os() {
        if key.to_string_lossy().starts_with("BUD_") {
            // Remove inherited configuration, then reapply this instance's file.
            command.env_remove(&key);
        }
    }
    command
        .envs(crate::config::environment_defaults(base)?)
        .env("BUD_MANAGED_LAUNCH", "1");
    Ok(command)
}

pub fn service_run(base: &std::path::Path) -> Result<()> {
    use std::os::unix::process::CommandExt;
    let binary = std::env::current_exe().context("cannot resolve managed daemon executable")?;
    let error = service_run_command(&binary, base)?.exec();
    Err(error).context("cannot execute managed daemon")
}

// ---------------------------------------------------------------------------
// Install / uninstall
// ---------------------------------------------------------------------------

fn require_managed_server(paths: &LifecyclePaths) -> Result<()> {
    anyhow::ensure!(crate::config::environment_defaults(&paths.base_dir)?.iter().any(|(key, value)| key == "BUD_SERVER_URL" && !value.is_empty()), "set BUD_SERVER_URL in {} before managed startup (foreground development uses the shell environment)", paths.env_file.display());
    Ok(())
}

pub fn service_install(paths: &LifecyclePaths) -> Result<()> {
    let manager = ServiceManager::detect();
    paths.verify_service(manager)?;
    anyhow::ensure!(
        read_live_pid(paths).is_none() || crate::instance::managed_running(&paths.base_dir),
        "this instance runs in the foreground; stop its Cargo command before replacing it"
    );
    std::fs::create_dir_all(&paths.log_dir)
        .with_context(|| format!("cannot create {}", paths.log_dir.display()))?;

    require_managed_server(paths)?;
    match manager {
        ServiceManager::Launchd => {
            // Signal while the old job is still registered: its loaded plist
            // may allow only five seconds after bootout. Wait before unloading.
            stop_selected_daemon(paths)?;
            let unloaded = unload_launchd(paths)?;
            let plist_path = paths.launchd_plist_path();
            if let Some(parent) = plist_path.parent() {
                std::fs::create_dir_all(parent)?;
            }
            std::fs::write(&plist_path, launchd_plist(paths))
                .with_context(|| format!("cannot write {}", plist_path.display()))?;
            launchd_bootstrap(&plist_path, unloaded)?;
            println!(
                "Installed launchd agent {plist_path}",
                plist_path = plist_path.display()
            );
        }
        ServiceManager::SystemdUser => {
            let unit_path = paths.systemd_unit_path();
            if let Some(parent) = unit_path.parent() {
                std::fs::create_dir_all(parent)?;
            }
            std::fs::write(&unit_path, systemd_unit(paths))
                .with_context(|| format!("cannot write {}", unit_path.display()))?;
            run_checked("systemctl", &["--user", "daemon-reload"])?;
            run_checked(
                "systemctl",
                &["--user", "enable", &paths.systemd_unit_name()],
            )?;
            // Explicit stop/verify/start: do not replace a daemon whose browser
            // cleanup failed. daemon-reload applied the new stop budget first.
            run_checked("systemctl", &["--user", "stop", &paths.systemd_unit_name()])?;
            anyhow::ensure!(
                read_live_pid(paths).is_none(),
                "daemon shutdown is unconfirmed"
            );
            ensure_profiles_stopped(paths)?;
            run_checked(
                "systemctl",
                &["--user", "start", &paths.systemd_unit_name()],
            )?;
            // Linger keeps the user manager (and Bud) alive without an open
            // session. Best-effort: polkit may refuse on hardened distros.
            if !run_quiet("loginctl", &["enable-linger"]) {
                println!(
                    "warning: could not enable lingering; Bud will stop when you log out.\n\
                     Run `loginctl enable-linger {}` manually (may need sudo).",
                    whoami()
                );
            }
            println!(
                "Installed systemd user service {unit}",
                unit = unit_path.display()
            );
        }
        ServiceManager::None => {
            bail!(
                "no supported service manager found (need launchd or systemd --user); \
                 run `bud start` for pidfile-managed background mode or `bud run` for foreground"
            );
        }
    }
    println!("Bud is running in the background. Try `bud status`.");
    Ok(())
}

pub fn service_uninstall(paths: &LifecyclePaths) -> Result<()> {
    let manager = ServiceManager::detect();
    paths.verify_service(manager)?;
    if !paths.service_installed(manager) {
        println!("No service installed for {}.", paths.base_dir.display());
        return Ok(());
    }
    match manager {
        ServiceManager::Launchd => {
            let plist_path = paths.launchd_plist_path();
            stop_selected_daemon(paths)?;
            unload_launchd(paths)?;
            if plist_path.is_file() {
                std::fs::remove_file(&plist_path)?;
            }
            println!("Removed launchd agent (identity and terminal sessions untouched).");
        }
        ServiceManager::SystemdUser => {
            let unit_path = paths.systemd_unit_path();
            let _ = run_quiet(
                "systemctl",
                &["--user", "disable", "--now", &paths.systemd_unit_name()],
            );
            if unit_path.is_file() {
                std::fs::remove_file(&unit_path)?;
            }
            let _ = run_quiet("systemctl", &["--user", "daemon-reload"]);
            println!("Removed systemd user service (identity and terminal sessions untouched).");
        }
        ServiceManager::None => {
            println!("No service manager detected; nothing to uninstall.");
        }
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Verbs
// ---------------------------------------------------------------------------

pub fn start(paths: &LifecyclePaths) -> Result<()> {
    let manager = ServiceManager::detect();
    if paths.service_installed(manager) {
        paths.verify_service(manager)?;
        match manager {
            ServiceManager::Launchd => {
                service_install(paths)?;
            }
            ServiceManager::SystemdUser => {
                run_checked(
                    "systemctl",
                    &["--user", "start", &paths.systemd_unit_name()],
                )?;
            }
            ServiceManager::None => unreachable!(),
        }
        println!("Bud started. Try `bud status`.");
        return Ok(());
    }
    start_pidfile(paths)
}

pub fn stop(paths: &LifecyclePaths) -> Result<()> {
    let manager = ServiceManager::detect();
    if paths.service_installed(manager) {
        paths.verify_service(manager)?;
        match manager {
            ServiceManager::Launchd => {
                stop_selected_daemon(paths)?;
                unload_launchd(paths)?;
            }
            ServiceManager::SystemdUser => {
                run_checked("systemctl", &["--user", "stop", &paths.systemd_unit_name()])?;
                anyhow::ensure!(
                    read_live_pid(paths).is_none(),
                    "daemon shutdown is unconfirmed"
                );
                ensure_profiles_stopped(paths)?;
            }
            ServiceManager::None => unreachable!(),
        }
    } else {
        stop_pidfile(paths)?;
    }
    println!("Bud stopped. Terminal sessions keep running; they reattach on the next start.");
    Ok(())
}

pub fn restart(paths: &LifecyclePaths) -> Result<()> {
    let manager = ServiceManager::detect();
    if paths.service_installed(manager) {
        paths.verify_service(manager)?;
        match manager {
            ServiceManager::Launchd => {
                // Re-register, rather than kickstart a stale shell-based job.
                service_install(paths)?;
            }
            ServiceManager::SystemdUser => {
                service_install(paths)?;
            }
            ServiceManager::None => unreachable!(),
        }
        println!("Bud restarted. Terminal sessions reattach automatically.");
        return Ok(());
    }
    anyhow::ensure!(
        !daemon_running(paths) || crate::instance::managed_running(&paths.base_dir),
        "this instance runs in the foreground; stop and rerun its Cargo command to restart it"
    );
    stop_pidfile(paths)?;
    start_pidfile(paths)
}

pub async fn status(paths: &LifecyclePaths, args: &BudArgs) -> Result<()> {
    let manager = ServiceManager::detect();
    paths.verify_service(manager)?;
    println!("Bud status");
    println!("==========");
    let current = crate::upgrade::current_release_version();
    if !crate::version::is_release_build() {
        // Dev builds always "differ" from stable, so the update nag would be
        // permanent and would advise a command the guard refuses. Say what
        // this binary is and skip the manifest probe entirely.
        println!("version: {current} (dev build; `bud upgrade --force` replaces it with stable)");
    } else {
        // Best-effort update check: short budget, silent on failure.
        match crate::upgrade::fetch_manifest(crate::upgrade::STATUS_CHECK_TIMEOUT).await {
            Ok(manifest) if crate::upgrade::update_available(&current, &manifest.version) => {
                println!(
                    "version: {current} (update available: {} — run `bud upgrade`)",
                    crate::upgrade::normalize_version(&manifest.version)
                );
            }
            Ok(_) => println!("version: {current} (up to date)"),
            Err(_) => println!("version: {current}"),
        }
    }
    println!("CLI build: {}", crate::version::version_line());
    println!("base: {}", paths.base_dir.display());
    println!(
        "executable: {} (running daemon build not queried)",
        paths.binary.display()
    );
    println!("service manager: {}", manager.describe());
    println!(
        "service identity: {} / {}",
        paths.launchd_label(),
        paths.systemd_unit_name()
    );

    let installed = paths.service_installed(manager);
    let state = if installed {
        match manager {
            ServiceManager::Launchd => launchd_state(paths),
            ServiceManager::SystemdUser => systemd_state(paths),
            ServiceManager::None => "unknown".to_string(),
        }
    } else {
        "not installed (run `bud service install`)".to_string()
    };
    println!("service: {state}");

    match read_live_pid(paths) {
        Some(pid) => println!("daemon pid: {pid}"),
        None => {
            if !installed {
                println!("daemon pid: not running");
            }
        }
    }

    match load_identity(&paths.identity_file).await? {
        Some(identity) => {
            println!("identity: `{}` ({})", identity.name, identity.machine_id);
        }
        None => {
            println!("identity: not claimed — run `bud claim` (the claim link prints there)");
        }
    }

    let env = load_env_file(paths);
    let server = env
        .iter()
        .rev()
        .find(|(k, _)| k == "BUD_SERVER_URL")
        .map(|(_, v)| v.clone())
        .unwrap_or_else(|| args.server.clone());
    println!("managed server: {server}");
    println!("interactive server: {}", args.server);
    match configured_llm_url(paths, args) {
        Some(url) => {
            let client = reqwest::Client::new();
            match crate::local_llm::probe_ds4_url(&client, &url).await {
                Ok((crate::local_llm::Ds4ModelMatch::Found(served), _)) => {
                    println!("llm: ds4 at {url} (serving `{served}`)");
                }
                Ok((_, models)) if !models.is_empty() => {
                    println!(
                        "llm: local server at {url} serving {} (experimental)",
                        models.join(", ")
                    );
                }
                _ => println!("llm: configured at {url} but no server responded"),
            }
        }
        None => println!("llm: not configured (enable with `bud llm enable <url>`)"),
    }
    println!(
        "holders: {} terminal holder(s) running",
        holder_count(paths)
    );
    println!("logs: {} (tail with `bud logs`)", paths.log_file.display());
    Ok(())
}

pub fn logs(paths: &LifecyclePaths, lines: usize, follow: bool) -> Result<()> {
    let path = &paths.log_file;
    if !path.is_file() {
        bail!(
            "no log file at {} (the service writes it after the first managed start)",
            path.display()
        );
    }
    let mut file = std::fs::File::open(path)?;
    let content = {
        let mut buf = String::new();
        file.read_to_string(&mut buf)?;
        buf
    };
    let tail_start = content.lines().count().saturating_sub(lines);
    for line in content.lines().skip(tail_start) {
        println!("{line}");
    }
    if !follow {
        return Ok(());
    }
    let mut offset = file.seek(SeekFrom::End(0))?;
    loop {
        std::thread::sleep(std::time::Duration::from_millis(500));
        let len = std::fs::metadata(path)?.len();
        if len < offset {
            offset = 0; // rotated/truncated
        }
        if len > offset {
            let mut file = std::fs::File::open(path)?;
            file.seek(SeekFrom::Start(offset))?;
            let mut chunk = String::new();
            file.read_to_string(&mut chunk)?;
            print!("{chunk}");
            use std::io::Write as _;
            std::io::stdout().flush().ok();
            offset = len;
        }
    }
}

// ---------------------------------------------------------------------------
// Local LLM (`bud llm probe|enable|disable`)
// ---------------------------------------------------------------------------

pub const LLM_ENV_KEY: &str = "BUD_LOCAL_LLM_DS4_URL";
pub const LLM_GENERIC_ENV_KEY: &str = "BUD_LOCAL_LLM_URL";
const LLM_DEFAULT_CANDIDATES: &[&str] = &["http://127.0.0.1:8888/v1", "http://127.0.0.1:8000/v1"];

fn configured_llm_url(paths: &LifecyclePaths, args: &BudArgs) -> Option<String> {
    let env = load_env_file(paths);
    env.iter()
        .find(|(key, _)| key == LLM_ENV_KEY)
        .or_else(|| env.iter().find(|(key, _)| key == LLM_GENERIC_ENV_KEY))
        .map(|(_, value)| value.clone())
        .or_else(|| args.local_llm_ds4_url.clone())
        .or_else(|| args.local_llm_url.clone())
}

pub async fn llm_probe(
    paths: &LifecyclePaths,
    args: &BudArgs,
    url: Option<String>,
    require_validated: bool,
) -> Result<()> {
    let candidates: Vec<String> = match url {
        Some(url) => vec![url],
        None => {
            let mut candidates = Vec::new();
            if let Some(configured) = configured_llm_url(paths, args) {
                candidates.push(configured);
            }
            for default in LLM_DEFAULT_CANDIDATES {
                if !candidates.iter().any(|c| c == default) {
                    candidates.push((*default).to_string());
                }
            }
            candidates
        }
    };

    let client = reqwest::Client::new();
    for candidate in &candidates {
        match crate::local_llm::probe_ds4_url(&client, candidate).await {
            Ok((family, models)) if !models.is_empty() => {
                let validated = matches!(family, crate::local_llm::Ds4ModelMatch::Found(_));
                if require_validated && !validated {
                    println!(
                        "{candidate} serves {} model(s) ({}) but none from a validated family.",
                        models.len(),
                        models.join(", ")
                    );
                    continue;
                }
                if let crate::local_llm::Ds4ModelMatch::Found(served) = &family {
                    println!("Found a DeepSeek v4 server at {candidate} (serving `{served}`).");
                } else {
                    println!(
                        "Found a local LLM server at {candidate} serving {} model(s): {} (experimental - unvalidated for agentic tool use).",
                        models.len(),
                        models.join(", ")
                    );
                }
                println!("Enable it with: bud llm enable {candidate}");
                return Ok(());
            }
            Ok(_) => {
                println!("{candidate} answered but advertised no models.");
            }
            Err(_) => {}
        }
    }
    bail!(
        "no local LLM server found (tried {})",
        candidates.join(", ")
    );
}

pub async fn llm_enable(paths: &LifecyclePaths, url: String, force: bool) -> Result<()> {
    let client = reqwest::Client::new();
    match crate::local_llm::probe_ds4_url(&client, &url).await {
        Ok((crate::local_llm::Ds4ModelMatch::Found(served), _)) => {
            println!("Verified DeepSeek v4 at {url} (serving `{served}`).");
        }
        Ok((_, models)) if !models.is_empty() => {
            println!(
                "Verified a local LLM server at {url} serving {} model(s): {}.",
                models.len(),
                models.join(", ")
            );
            println!(
                "Note: these models are experimental for agentic use (unvalidated tool calling)."
            );
        }
        Ok(_) if !force => {
            bail!("{url} answered but advertised no models. Rerun with --force to persist anyway.");
        }
        Err(err) if !force => {
            bail!("could not reach {url}: {err}. Rerun with --force to persist anyway.");
        }
        _ => {
            println!("warning: persisting {url} without a successful probe (--force).");
        }
    }
    // Validation IS the daemon's own config parser (normalize_ds4_url
    // delegates to it), so what we persist here cannot be rejected at
    // startup. New installs write the generic key; the legacy ds4-named
    // key is removed so it can never shadow the generic one.
    crate::local_llm::normalize_ds4_url(&url)?;
    upsert_env_var(&paths.env_file, LLM_GENERIC_ENV_KEY, &url)?;
    let _ = remove_env_var(&paths.env_file, LLM_ENV_KEY)?;
    println!(
        "Saved {LLM_GENERIC_ENV_KEY} to {}.",
        paths.env_file.display()
    );
    println!("Apply it with: {}", paths.command_hint("restart"));
    Ok(())
}

pub fn llm_disable(paths: &LifecyclePaths) -> Result<()> {
    let removed_generic = remove_env_var(&paths.env_file, LLM_GENERIC_ENV_KEY)?;
    let removed_legacy = remove_env_var(&paths.env_file, LLM_ENV_KEY)?;
    if removed_generic || removed_legacy {
        println!(
            "Removed the local LLM endpoint from {}.",
            paths.env_file.display()
        );
        println!("Apply it with: {}", paths.command_hint("restart"));
    } else {
        println!("Local LLM endpoint was not configured; nothing to do.");
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Pidfile fallback (no service manager, or service not installed)
// ---------------------------------------------------------------------------

fn start_pidfile(paths: &LifecyclePaths) -> Result<()> {
    if let Some(pid) = read_live_pid(paths) {
        println!("Bud is already running (pid {pid}).");
        return Ok(());
    }
    ensure_profiles_stopped(paths)?;
    require_managed_server(paths)?;
    std::fs::create_dir_all(&paths.log_dir)?;
    let log = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&paths.log_file)?;
    let log_err = log.try_clone()?;

    let mut command = service_run_command(&paths.binary, &paths.base_dir)?;
    command
        .stdin(std::process::Stdio::null())
        .stdout(log)
        .stderr(log_err);
    // Detach from our session so closing this terminal does not kill it.
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        unsafe {
            command.pre_exec(|| {
                nix::unistd::setsid().map_err(std::io::Error::other)?;
                Ok(())
            });
        }
    }
    let mut child = command
        .spawn()
        .with_context(|| format!("failed to spawn {}", paths.binary.display()))?;
    // The child records its PID only after acquiring its instance lock.
    let started = std::time::Instant::now();
    while read_live_pid(paths) != Some(child.id()) {
        if let Some(status) = child.try_wait()? {
            bail!(
                "daemon exited ({status}); inspect {}",
                paths.log_file.display()
            );
        }
        anyhow::ensure!(
            started.elapsed() < std::time::Duration::from_secs(5),
            "daemon did not start; inspect {}",
            paths.log_file.display()
        );
        std::thread::sleep(std::time::Duration::from_millis(25));
    }
    println!(
        "Bud started in the background (pid {}, logs at {}).",
        child.id(),
        paths.log_file.display()
    );
    println!(
        "Note: without a service install it will not survive a reboot; run `bud service install`."
    );
    Ok(())
}

fn stop_pidfile(paths: &LifecyclePaths) -> Result<()> {
    let Some(_) = read_live_pid(paths) else {
        println!("Bud is not running (no live pidfile).");
        return ensure_profiles_stopped(paths);
    };
    stop_selected_daemon(paths)
}

fn stop_selected_daemon(paths: &LifecyclePaths) -> Result<()> {
    let Some(pid) = read_live_pid(paths) else {
        return ensure_profiles_stopped(paths);
    };
    // Recheck locked ownership immediately before signaling. Never signal a
    // process group: terminal holders share the binary name and must survive.
    anyhow::ensure!(
        read_live_pid(paths) == Some(pid),
        "daemon ownership changed before shutdown"
    );
    nix::sys::signal::kill(
        nix::unistd::Pid::from_raw(pid as i32),
        nix::sys::signal::Signal::SIGTERM,
    )
    .with_context(|| format!("failed to signal pid {pid}"))?;
    wait_for_daemon_exit(pid, STOP_WAIT, || read_live_pid(paths), process_alive)?;
    ensure_profiles_stopped(paths)
}

fn process_alive(pid: u32) -> bool {
    nix::sys::signal::kill(nix::unistd::Pid::from_raw(pid as i32), None)
        != Err(nix::errno::Errno::ESRCH)
}

fn wait_for_daemon_exit(
    pid: u32,
    budget: std::time::Duration,
    mut owner: impl FnMut() -> Option<u32>,
    mut alive: impl FnMut(u32) -> bool,
) -> Result<()> {
    let started = std::time::Instant::now();
    loop {
        let current = owner();
        anyhow::ensure!(
            current.is_none() || current == Some(pid),
            "daemon was replaced during shutdown; no replacement started"
        );
        if current.is_none() && !alive(pid) {
            return Ok(());
        }
        anyhow::ensure!(
            started.elapsed() < budget,
            "daemon {pid} is still shutting down; no replacement started"
        );
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
}

fn ensure_profiles_stopped(paths: &LifecyclePaths) -> Result<()> {
    // Read-only ownership check. Never stop a process found through a profile
    // lock or clear live singleton files as part of service replacement.
    crate::browser::addon::claim_profiles(&paths.base_dir)
        .map(drop)
        .context("browser cleanup is unconfirmed; no replacement started")
}

fn unload_launchd(paths: &LifecyclePaths) -> Result<bool> {
    let target = gui_domain_target(paths);
    let state = Command::new("launchctl")
        .args(["print", &target])
        .output()
        .context("cannot inspect selected launchd job")?;
    if !state.status.success() {
        return Ok(false);
    }
    // A job can be starting (or auto-restarted) before it acquires the instance
    // lock. Do not bootout an unverified live PID and invoke its old short timer.
    for line in String::from_utf8_lossy(&state.stdout).lines() {
        if let Some(pid) = line
            .trim()
            .strip_prefix("pid = ")
            .and_then(|v| v.parse::<u32>().ok())
        {
            anyhow::ensure!(pid > 1 && pid <= i32::MAX as u32 && !process_alive(pid),
                "selected launchd job is still running without confirmed shutdown; no replacement started");
        }
    }
    anyhow::ensure!(
        read_live_pid(paths).is_none(),
        "daemon restarted before service unload"
    );
    run_checked("launchctl", &["bootout", &target])?;
    let started = std::time::Instant::now();
    while run_quiet("launchctl", &["print", &target]) {
        anyhow::ensure!(
            started.elapsed() < std::time::Duration::from_secs(5),
            "old launchd job did not unload; no replacement started"
        );
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    anyhow::ensure!(
        read_live_pid(paths).is_none(),
        "daemon restarted during service unload"
    );
    ensure_profiles_stopped(paths)?;
    Ok(true)
}

/// Whether a pidfile-managed daemon is currently alive (upgrade uses this
/// to decide between restart and a start hint).
pub(crate) fn daemon_running(paths: &LifecyclePaths) -> bool {
    read_live_pid(paths).is_some()
}

fn read_live_pid(paths: &LifecyclePaths) -> Option<u32> {
    crate::instance::running_pid(&paths.base_dir)
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

fn gui_domain() -> String {
    format!("gui/{}", nix::unistd::getuid().as_raw())
}

fn gui_domain_target(paths: &LifecyclePaths) -> String {
    format!("{}/{}", gui_domain(), paths.launchd_label())
}

fn whoami() -> String {
    std::env::var("USER").unwrap_or_else(|_| "<user>".to_string())
}

fn launchd_state(paths: &LifecyclePaths) -> String {
    let target = gui_domain_target(paths);
    match Command::new("launchctl").args(["print", &target]).output() {
        Ok(out) if out.status.success() => {
            let text = String::from_utf8_lossy(&out.stdout);
            if text.contains("state = running") {
                "running".to_string()
            } else {
                "loaded (not running)".to_string()
            }
        }
        _ => "installed (not loaded — `bud start`)".to_string(),
    }
}

fn systemd_state(paths: &LifecyclePaths) -> String {
    match Command::new("systemctl")
        .args(["--user", "is-active", &paths.systemd_unit_name()])
        .output()
    {
        Ok(out) => String::from_utf8_lossy(&out.stdout).trim().to_string(),
        Err(_) => "unknown".to_string(),
    }
}

fn holder_count(paths: &LifecyclePaths) -> usize {
    let Ok(out) = Command::new("ps").args(["ax", "-o", "command"]).output() else {
        return 0;
    };
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .filter(|line| {
            line.contains("bud term-hold")
                && line.contains(
                    &paths
                        .terminal_base_dir
                        .join("term")
                        .to_string_lossy()
                        .to_string(),
                )
        })
        .count()
}

fn run_checked(program: &str, args: &[&str]) -> Result<()> {
    let output = Command::new(program)
        .args(args)
        .output()
        .with_context(|| format!("failed to run {program}"))?;
    if !output.status.success() {
        bail!(
            "{program} {} failed: {}",
            args.join(" "),
            String::from_utf8_lossy(&output.stderr).trim()
        );
    }
    Ok(())
}

fn launchd_bootstrap(plist: &std::path::Path, unloaded: bool) -> Result<()> {
    let domain = gui_domain();
    let plist = plist.to_string_lossy();
    let started = std::time::Instant::now();
    loop {
        let output = Command::new("launchctl")
            .args(["bootstrap", &domain, &plist])
            .output()
            .context("failed to run launchctl")?;
        if output.status.success() {
            return Ok(());
        }
        // Successful bootout can return before launchd removes the old job.
        // Immediate bootstrap then returns EIO (5). Only retry this reload
        // race, never arbitrary errors or an unsuccessful initial unload.
        if unloaded
            && output.status.code() == Some(5)
            && started.elapsed() < std::time::Duration::from_secs(5)
        {
            std::thread::sleep(std::time::Duration::from_millis(100));
            continue;
        }
        bail!(
            "launchctl bootstrap {domain} {plist} failed: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        );
    }
}

fn run_quiet(program: &str, args: &[&str]) -> bool {
    Command::new(program)
        .args(args)
        .output()
        .map(|out| out.status.success())
        .unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shutdown_wait_requires_process_exit_and_rejects_replacement_or_timeout() {
        let budget = std::time::Duration::from_millis(200);
        let mut checks = 0;
        wait_for_daemon_exit(
            42,
            budget,
            || None,
            |_| {
                checks += 1;
                checks < 2
            },
        )
        .unwrap();
        assert_eq!(checks, 2, "lock release alone is not process exit");
        assert!(wait_for_daemon_exit(42, budget, || Some(43), |_| false).is_err());
        assert!(
            wait_for_daemon_exit(42, std::time::Duration::ZERO, || Some(42), |_| true).is_err()
        );
    }

    fn test_paths() -> LifecyclePaths {
        LifecyclePaths {
            base_dir: PathBuf::from("/home/user/.bud"),
            binary: PathBuf::from("/home/user/.bud/bin/bud"),
            env_file: PathBuf::from("/home/user/.bud/bud.env"),
            log_dir: PathBuf::from("/home/user/.bud/logs"),
            log_file: PathBuf::from("/home/user/.bud/logs/daemon.log"),
            pid_file: PathBuf::from("/home/user/.bud/bud.pid"),
            identity_file: PathBuf::from("/home/user/.bud/identity.json"),
            terminal_base_dir: PathBuf::from("/home/user/.bud"),
        }
    }

    #[test]
    fn separate_bases_have_separate_services_and_ownership() {
        let mut production = test_paths();
        production.base_dir = home_dir().join(".bud");
        assert_eq!(production.launchd_label(), LAUNCHD_LABEL);
        assert_eq!(production.systemd_unit_name(), SYSTEMD_UNIT_NAME);
        let mut dev = test_paths();
        dev.base_dir = home_dir().join(".bud-dev");
        assert_ne!(dev.launchd_plist_path(), production.launchd_plist_path());
        assert_ne!(dev.systemd_unit_path(), production.systemd_unit_path());
        assert!(service_matches(
            &dev,
            ServiceManager::Launchd,
            &launchd_plist(&dev)
        ));
        assert!(!service_matches(
            &production,
            ServiceManager::Launchd,
            &launchd_plist(&dev)
        ));
        assert!(service_matches(
            &dev,
            ServiceManager::SystemdUser,
            &systemd_unit(&dev)
        ));
        assert!(!service_matches(
            &production,
            ServiceManager::SystemdUser,
            &systemd_unit(&dev)
        ));
        let dir = tempfile::tempdir().unwrap();
        let alias = dir.path().join("alias");
        std::fs::create_dir_all(dir.path().join("base")).unwrap();
        std::os::unix::fs::symlink(dir.path().join("base"), &alias).unwrap();
        dev.base_dir = alias.join("future");
        production.base_dir = dir.path().join("base/future");
        assert_eq!(dev.launchd_label(), production.launchd_label());
    }

    #[test]
    fn systemd_unit_carries_holder_safe_directives() {
        let unit = systemd_unit(&test_paths());
        assert!(
            unit.contains("KillMode=process"),
            "holders must survive restarts"
        );
        assert!(
            unit.contains("ExecStart=\"/home/user/.bud/bin/bud\" service-run \"/home/user/.bud\"")
        );
        assert!(unit.contains("Restart=on-failure"));
        assert!(unit.contains("TimeoutStopSec=45"));
        assert!(unit.contains("StandardOutput=append:/home/user/.bud/logs/daemon.log"));
        assert!(unit.contains("WantedBy=default.target"));
    }

    #[test]
    fn launchd_plist_launches_bud_directly_and_abandons_process_group() {
        let plist = launchd_plist(&test_paths());
        assert!(
            plist.contains("<key>AbandonProcessGroup</key>"),
            "holders must survive"
        );
        assert!(plist.contains("dev.bud.daemon"));
        assert!(plist.contains("<string>/home/user/.bud/bin/bud</string>"));
        assert!(plist.contains("<string>service-run</string>"));
        assert!(plist.contains("<string>/home/user/.bud</string>"));
        assert!(!plist.contains("/bin/sh"));
        assert!(plist.contains("<key>RunAtLoad</key>"));
        assert!(plist.contains("<key>ExitTimeOut</key>\n\t<integer>45</integer>"));
        assert!(plist.contains("<key>ProcessType</key>\n\t<string>Interactive</string>"));
        assert!(plist.contains("/home/user/.bud/logs/daemon.log"));
        // KeepAlive on failure only: `bud stop` must stick.
        assert!(plist.contains("<key>SuccessfulExit</key>"));
    }

    #[test]
    fn direct_service_loads_installer_env_as_data_and_pins_base() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().join("Bud's & config");
        std::fs::create_dir(&base).unwrap();
        std::fs::write(base.join("bud.env"),
            "BUD_SERVER_URL='wss://example.test/ws'\nBUD_BASE_DIR='/wrong'\nNAME='it'\\''s bud'\nLITERAL='$(touch never-execute)'\n").unwrap();
        let command = service_run_command(std::path::Path::new("/bud"), &base).unwrap();
        let env: std::collections::HashMap<_, _> = command
            .get_envs()
            .map(|(key, value)| {
                (
                    key.to_string_lossy().into_owned(),
                    value
                        .map(|v| v.to_string_lossy().into_owned())
                        .unwrap_or_default(),
                )
            })
            .collect();
        assert_eq!(env["BUD_SERVER_URL"], "wss://example.test/ws");
        assert_eq!(env["NAME"], "it's bud");
        assert_eq!(env["LITERAL"], "$(touch never-execute)");
        let args: Vec<_> = command.get_args().collect();
        assert_eq!(args[0], "--base-dir");
        assert_eq!(args[1], base.as_os_str());
        assert_eq!(args[2], "--terminal-enabled");
        assert_eq!(args[3], "run");
        std::fs::remove_file(base.join("bud.env")).unwrap();
        assert_eq!(
            service_run_command(std::path::Path::new("/bud"), &base)
                .unwrap()
                .get_envs()
                .filter(|(_, value)| value.is_some())
                .count(),
            1
        );
        std::fs::create_dir(base.join("bud.env")).unwrap();
        assert!(service_run_command(std::path::Path::new("/bud"), &base).is_err());
    }

    #[test]
    fn launchd_arguments_escape_xml_without_shell_quoting() {
        let mut paths = test_paths();
        paths.base_dir = PathBuf::from("/tmp/Bud's & <base>");
        paths.binary = paths.base_dir.join("bin/bud");
        let plist = launchd_plist(&paths);
        assert!(plist.contains("<string>/tmp/Bud's &amp; &lt;base&gt;/bin/bud</string>"));
        assert!(plist.contains("<string>/tmp/Bud's &amp; &lt;base&gt;</string>"));
        #[cfg(target_os = "macos")]
        {
            use std::io::Write;
            let mut child = Command::new("/usr/bin/plutil")
                .args(["-lint", "-"])
                .stdin(std::process::Stdio::piped())
                .spawn()
                .unwrap();
            child
                .stdin
                .take()
                .unwrap()
                .write_all(plist.as_bytes())
                .unwrap();
            assert!(child.wait().unwrap().success());
        }
    }

    #[test]
    fn generated_files_pass_the_doctor_supervision_parsers() {
        // The doctor validates installed service files for holder-safe
        // directives; the generators must always satisfy it.
        let paths = test_paths();
        assert_eq!(
            crate::doctor::plist_abandon_process_group(&launchd_plist(&paths)),
            Some(true)
        );
        assert_eq!(
            crate::doctor::systemd_unit_kill_mode(&systemd_unit(&paths)).as_deref(),
            Some("process")
        );
    }

    #[test]
    fn env_upsert_replaces_appends_and_removes_surgically() {
        let dir = std::env::temp_dir().join(format!("bud-lifecycle-env-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("bud.env");
        std::fs::write(
            &path,
            "BUD_SERVER_URL='wss://app.bud.dev/ws'\nBUD_TERMINAL_ENABLED=true\n",
        )
        .unwrap();

        upsert_env_var(&path, LLM_ENV_KEY, "http://127.0.0.1:8888/v1").unwrap();
        let content = std::fs::read_to_string(&path).unwrap();
        assert!(content.contains("BUD_LOCAL_LLM_DS4_URL='http://127.0.0.1:8888/v1'"));
        assert!(
            content.starts_with("BUD_SERVER_URL='wss://app.bud.dev/ws'"),
            "other lines preserved"
        );

        // Replace, not duplicate.
        upsert_env_var(&path, LLM_ENV_KEY, "http://127.0.0.1:8000/v1").unwrap();
        let content = std::fs::read_to_string(&path).unwrap();
        assert_eq!(content.matches(LLM_ENV_KEY).count(), 1);
        assert!(content.contains("8000"));

        assert!(remove_env_var(&path, LLM_ENV_KEY).unwrap());
        let content = std::fs::read_to_string(&path).unwrap();
        assert!(!content.contains(LLM_ENV_KEY));
        assert!(content.contains("BUD_TERMINAL_ENABLED=true"));
        assert!(!remove_env_var(&path, LLM_ENV_KEY).unwrap());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn llm_enable_key_migration_prefers_generic_and_removes_legacy() {
        let dir = std::env::temp_dir().join(format!("bud-llm-key-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("bud.env");
        std::fs::write(&path, "BUD_LOCAL_LLM_DS4_URL='http://127.0.0.1:8888/v1'\n").unwrap();

        // What llm_enable does post-migration: generic upsert + legacy removal.
        upsert_env_var(&path, LLM_GENERIC_ENV_KEY, "http://127.0.0.1:8888/v1").unwrap();
        remove_env_var(&path, LLM_ENV_KEY).unwrap();
        let content = std::fs::read_to_string(&path).unwrap();
        assert!(content.contains("BUD_LOCAL_LLM_URL='http://127.0.0.1:8888/v1'"));
        assert!(!content.contains("BUD_LOCAL_LLM_DS4_URL"));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn env_file_parser_handles_installer_format() {
        let parsed = parse_env_file(
            "BUD_SERVER_URL='wss://app.bud.dev/ws'\nBUD_TERMINAL_ENABLED=true\n# comment\n\nexport BUD_BASE_DIR=\"/home/u/.bud\"\nBAD LINE\nWEIRD-KEY='x'\n",
        );
        assert_eq!(
            parsed,
            vec![
                (
                    "BUD_SERVER_URL".to_string(),
                    "wss://app.bud.dev/ws".to_string()
                ),
                ("BUD_TERMINAL_ENABLED".to_string(), "true".to_string()),
                ("BUD_BASE_DIR".to_string(), "/home/u/.bud".to_string()),
            ]
        );
    }

    #[test]
    fn env_file_parser_unescapes_single_quotes() {
        let parsed = parse_env_file(r"NAME='it'\''s bud'");
        assert_eq!(parsed, vec![("NAME".to_string(), "it's bud".to_string())]);
    }
}

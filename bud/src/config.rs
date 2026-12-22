use std::path::PathBuf;

use clap::{Args, Parser, Subcommand, ValueEnum};

/// Bud (device agent) CLI arguments.
#[derive(Debug, Parser, Clone)]
#[command(name = "bud", about = "Bud device agent", version)]
pub struct BudArgs {
    #[arg(
        long,
        env = "BUD_SERVER_URL",
        default_value = "wss://localhost:8443/ws"
    )]
    pub server: String,

    #[arg(long, env = "BUD_GRPC_CONTROL_URL")]
    pub grpc_control_url: Option<String>,

    #[arg(long, env = "BUD_GRPC_DATA_URL")]
    pub grpc_data_url: Option<String>,

    #[arg(long, env = "BUD_ENROLLMENT_TOKEN")]
    pub token: Option<String>,

    #[arg(long, env = "BUD_CLAIM_ID")]
    pub claim_id: Option<String>,

    /// Device display name. Defaults to the machine's short hostname when
    /// unset (see [`BudArgs::device_name`]); the service may suffix it
    /// (`host-2`, …) if the owning account already has a Bud by that name.
    #[arg(long, env = "BUD_DEVICE_NAME")]
    pub name: Option<String>,

    #[arg(long, env = "BUD_DEFAULT_CWD")]
    pub cwd: Option<String>,

    #[arg(long, env = "BUD_BASE_DIR")]
    pub base_dir: Option<String>,

    #[arg(long, env = "BUD_LOCAL", default_value_t = false)]
    pub local: bool,

    #[arg(long, env = "BUD_IDENTITY_FILE")]
    pub identity_file: Option<String>,

    #[arg(long, env = "BUD_RECONNECT_BASE_SEC", default_value_t = 5)]
    pub reconnect_base_sec: u64,

    #[arg(long, env = "BUD_TERMINAL_ENABLED", default_value_t = false)]
    pub terminal_enabled: bool,

    #[arg(long, env = "BUD_TERMINAL_BASE_DIR")]
    pub terminal_base_dir: Option<String>,

    #[arg(long, env = "BUD_TERMINAL_COLS", default_value_t = 200)]
    pub terminal_cols: u16,

    #[arg(long, env = "BUD_TERMINAL_ROWS", default_value_t = 50)]
    pub terminal_rows: u16,

    #[arg(long, env = "BUD_LOCAL_LLM_DS4_URL")]
    pub local_llm_ds4_url: Option<String>,

    /// Generic local OpenAI-compatible endpoint (any served model). The ds4
    /// variable above remains honored as the family alias and wins when both
    /// are set.
    #[arg(long, env = "BUD_LOCAL_LLM_URL")]
    pub local_llm_url: Option<String>,

    #[arg(
        long,
        env = "BUD_LOCAL_LLM_DS4_CONTEXT_TOKENS",
        default_value_t = 100_000
    )]
    pub local_llm_ds4_context_tokens: u64,

    #[arg(
        long,
        env = "BUD_LOCAL_LLM_DS4_MAX_OUTPUT_TOKENS",
        default_value_t = 384_000
    )]
    pub local_llm_ds4_max_output_tokens: u64,

    #[arg(long, env = "BUD_DEBUG", default_value_t = false)]
    pub debug: bool,

    #[command(subcommand)]
    pub command: Option<BudCommand>,
}

#[derive(Debug, Subcommand, Clone)]
pub enum BudCommand {
    /// Research public sources in a running Bud turn. Results are untrusted.
    #[command(
        after_help = "bud web search 'transit timetable' --limit 3 --json\nbud web read URL_OR_REFERENCE --start 0 --json\nUse pipefail. Exits 2 usage, 3 denied, 4 unavailable, 6 uncertain."
    )]
    Web {
        #[arg(long, global = true)]
        json: bool,
        #[command(subcommand)]
        command: crate::cli_integrations::Web,
    },
    /// Read, edit and publish this Bud's BUD.md and skills.
    #[command(after_help = "draft=$(bud content checkout) && cd \"$draft\"
bud content diff && bud content publish -m 'Update skill'
bud content edit -m 'Update' -- python3 /tmp/edit.py
Use pipefail. Exits 1 failed, 2 usage, 3 denied, 4 unavailable, 6 uncertain. Check bud receipt before retrying.")]
    Content {
        #[arg(long, global = true)]
        json: bool,
        #[command(subcommand)]
        command: crate::cli_content::Command,
    },
    /// Delegate work to the owner's threads during an active turn.
    #[command(
        after_help = "Use --file PATH or --file - for a JSON object. A waiting status ends the agent turn after this step. Check receipts before retrying changes."
    )]
    Thread {
        #[arg(long, global = true)]
        json: bool,
        #[arg(long, global = true)]
        file: Option<String>,
        #[command(subcommand)]
        command: crate::cli_integrations::Thread,
    },
    /// Manage drafts, inspect runs and request owner review during a human turn.
    #[command(
        after_help = "Provide a JSON object with --file PATH or --file - for stdin. Exit 5 means stop for owner review. Check receipts before retrying changes."
    )]
    Automation {
        #[arg(long, global = true)]
        json: bool,
        #[arg(long, global = true)]
        file: Option<String>,
        #[command(subcommand)]
        command: crate::cli_integrations::Automation,
    },
    /// Staged Google commands. Owner review required. Real accounts unavailable.
    #[command(
        after_help = "Supply reviewed JSON with --file PATH or --file - for stdin. Exit 5 requires owner input. Never retry exit 6 automatically."
    )]
    Google {
        #[arg(long, global = true)]
        json: bool,
        #[arg(long, global = true)]
        file: Option<String>,
        #[command(subcommand)]
        command: crate::cli_integrations::Google,
    },
    /// Show the machine and terminal for this Bud shell.
    #[command(
        after_help = "Example: bud context --json\nExits: 0 success, 1 failure, 2 usage, 3 denied, 4 unavailable, 5 pending, 6 outcome unknown. Use pipefail in pipelines."
    )]
    Context {
        /// Print one JSON value. Errors go to stderr.
        #[arg(long)]
        json: bool,
    },
    /// Look up the status of a command in this thread on this machine.
    #[command(
        after_help = "Example: bud receipt REQUEST_ID --json\nExits: 0 complete, 1 failure, 2 usage, 3 denied, 4 unavailable, 5 pending, 6 outcome unknown."
    )]
    Receipt {
        #[arg(value_parser = crate::cli::request_id)]
        request_id: String,
        /// Print one JSON value. Errors go to stderr.
        #[arg(long)]
        json: bool,
    },
    /// Request an owner decision about a phone source in a live human turn.
    Source {
        #[arg(long, global = true)]
        json: bool,
        #[command(subcommand)]
        command: crate::cli_app::Source,
    },
    /// Configure or query one installed app through the app API (Node 20+).
    #[command(mut_subcommands = crate::cli_app::app_help)]
    App {
        #[arg(long, global = true)]
        json: bool,
        /// Required installation name. Never uses a live turn for data reads.
        #[arg(long, global = true)]
        installation: Option<String>,
        /// Read arguments from stdin instead of flags. Required for request and install.
        #[arg(long, global = true)]
        file: Option<String>,
        #[command(subcommand)]
        command: crate::cli_app::App,
    },
    /// Read approved workout or sleep records during a running Bud turn.
    Health {
        #[arg(long, global = true)]
        json: bool,
        /// Supply all arguments as a JSON object with --file -.
        #[arg(long, global = true)]
        file: Option<String>,
        #[command(subcommand)]
        command: crate::cli_data::Health,
    },
    /// Read phone locations and observed visits during a running Bud turn.
    Location {
        #[arg(long, global = true)]
        json: bool,
        /// Supply all arguments as a JSON object with --file -.
        #[arg(long, global = true)]
        file: Option<String>,
        #[command(subcommand)]
        command: crate::cli_data::Location,
    },
    /// List or save places, or look up candidates with Geoapify.
    Places {
        #[arg(long, global = true)]
        json: bool,
        /// Supply all arguments as a JSON object with --file -.
        #[arg(long, global = true)]
        file: Option<String>,
        #[command(subcommand)]
        command: crate::cli_data::Places,
    },
    /// Read approved contact records during a running Bud turn.
    Contacts {
        #[arg(long, global = true)]
        json: bool,
        /// Read a JSON object from stdin with --file -.
        #[arg(long, global = true)]
        file: Option<String>,
        #[command(subcommand)]
        command: crate::cli_contacts::Command,
    },
    /// List and present private local HTTP apps on this Bud's default machine.
    WebView {
        #[arg(long, global = true)]
        json: bool,
        #[command(subcommand)]
        command: crate::cli_web_view::Command,
    },
    Doctor(DoctorArgs),
    /// Claim this device against the configured server, then exit
    /// (no-op success when an identity already exists).
    Claim,
    /// Run the daemon in the foreground (same as no subcommand).
    Run,
    /// Start the daemon (via the installed service, or detached with a
    /// pidfile when no service is installed).
    Start,
    /// Stop the daemon. Terminal sessions keep running and reattach.
    Stop,
    /// Restart the daemon.
    Restart,
    /// Show service state, daemon pid, identity, server, and holder count.
    Status,
    /// Tail the daemon log.
    Logs(LogsArgs),
    /// Manage the platform background service (launchd / systemd --user).
    #[command(subcommand)]
    Service(ServiceCommand),
    /// Manage the optional local LLM endpoint (DeepSeek v4).
    #[command(subcommand)]
    Llm(LlmCommand),
    /// Self-update from the stable release channel (checksum-verified
    /// atomic swap; restarts the daemon, terminal sessions survive).
    Upgrade(UpgradeArgs),
    /// Manage optional browser support (system Chrome/Chromium preferred,
    /// managed Chrome for Testing as plan B, managed Node runtime + helper).
    #[command(subcommand)]
    Browser(BrowserCommand),
}

#[derive(Debug, Subcommand, Clone)]
pub enum BrowserCommand {
    /// Execute one cell in the current thread's managed browser during a Bud turn.
    Exec(crate::cli_browser::Exec),
    /// Ask the user for help in this thread's browser and pause the Bud turn.
    Handoff(crate::cli_browser::Handoff),
    /// Detect or install a browser, install the pinned Node runtime and helper,
    /// probe the result and write `<base_dir>/browser/manifest.json`.
    Prepare(BrowserPrepareArgs),
    /// Show the prepared browser add-on with a fresh launch probe.
    Status(BrowserStatusArgs),
    /// Remove the manifest and managed runtime (profiles stay unless asked).
    Remove(BrowserRemoveArgs),
}

#[derive(Debug, Args, Clone, Default)]
pub struct BrowserPrepareArgs {
    /// Use this browser executable instead of detecting one.
    #[arg(long)]
    pub browser: Option<String>,

    /// Install the pinned managed Chrome for Testing build even if a system
    /// browser exists.
    #[arg(long, default_value_t = false)]
    pub managed: bool,

    /// Enable a native browser window for signing in (macOS; starts minimized).
    #[arg(long, conflicts_with = "headless")]
    pub headed: bool,

    /// Run without a native browser window.
    #[arg(long, conflicts_with = "headed")]
    pub headless: bool,

    /// Development: use this checkout's `bud/browser-helper` directory
    /// (must contain node_modules) instead of the embedded helper.
    #[arg(long)]
    pub helper_dir: Option<String>,

    /// Development: use this Node executable instead of the managed runtime.
    #[arg(long)]
    pub node: Option<String>,

    /// Accept download/restart prompts; preserve browser mode unless specified.
    #[arg(short = 'y', long, default_value_t = false)]
    pub yes: bool,

    /// Do not restart the daemon; print the command instead.
    #[arg(long, default_value_t = false)]
    pub no_restart: bool,

    /// Print the resulting manifest as JSON.
    #[arg(long, default_value_t = false)]
    pub json: bool,
}

#[derive(Debug, Args, Clone, Default)]
pub struct BrowserStatusArgs {
    #[arg(long, default_value_t = false)]
    pub json: bool,
}

#[derive(Debug, Args, Clone, Default)]
pub struct BrowserRemoveArgs {
    /// Keep the managed Chrome for Testing download (Node/helper still go).
    #[arg(long, default_value_t = false)]
    pub keep_managed_browser: bool,

    /// Also delete browser profiles under `<base_dir>/browser-profiles`
    /// (site sign-ins). Never implied.
    #[arg(long, default_value_t = false)]
    pub profiles: bool,

    /// Accept the daemon restart without prompting.
    #[arg(short = 'y', long, default_value_t = false)]
    pub yes: bool,

    /// Do not restart the daemon; print the command instead.
    #[arg(long, default_value_t = false)]
    pub no_restart: bool,
}

#[derive(Debug, Args, Clone)]
pub struct UpgradeArgs {
    /// Only report whether an update is available.
    #[arg(long, default_value_t = false)]
    pub check: bool,

    /// Replace a non-release (dev) build with the stable release. Without
    /// this, `bud upgrade` refuses to overwrite a binary that was not
    /// produced by the release pipeline.
    #[arg(long, default_value_t = false)]
    pub force: bool,
}

#[derive(Debug, Subcommand, Clone)]
pub enum LlmCommand {
    /// Check a URL (or the configured/default candidates) for a local
    /// DeepSeek v4 server; exits non-zero when none is found.
    Probe(LlmProbeArgs),
    /// Verify the endpoint serves DeepSeek v4, then persist it in bud.env.
    Enable(LlmEnableArgs),
    /// Remove the local LLM endpoint from bud.env.
    Disable,
}

#[derive(Debug, Args, Clone)]
pub struct LlmProbeArgs {
    /// Endpoint base URL, e.g. http://127.0.0.1:8888/v1.
    #[arg(long)]
    pub url: Option<String>,

    /// Succeed only when a validated model family (DeepSeek v4) is served.
    /// Used by the installer, which only auto-offers validated families.
    #[arg(long, default_value_t = false)]
    pub require_validated: bool,
}

#[derive(Debug, Args, Clone)]
pub struct LlmEnableArgs {
    /// Endpoint base URL, e.g. http://127.0.0.1:8888/v1.
    pub url: String,

    /// Persist even when the probe finds no DeepSeek v4 server right now.
    #[arg(long, default_value_t = false)]
    pub force: bool,
}

#[derive(Debug, Subcommand, Clone)]
pub enum ServiceCommand {
    /// Generate and load the platform service so Bud survives logout/reboot.
    Install,
    /// Unload and remove the platform service (identity untouched).
    Uninstall,
}

#[derive(Debug, Args, Clone)]
pub struct LogsArgs {
    /// Number of trailing lines to print.
    #[arg(short = 'n', long, default_value_t = 100)]
    pub lines: usize,

    /// Keep the log open and stream new lines.
    #[arg(short = 'f', long, default_value_t = false)]
    pub follow: bool,
}

#[derive(Debug, Args, Clone)]
pub struct DoctorArgs {
    #[arg(long, value_enum, default_value_t = DoctorFormat::Text)]
    pub format: DoctorFormat,

    #[arg(long, default_value_t = false)]
    pub strict: bool,

    /// One-shot cleanup of legacy tmux-era Bud terminal sessions
    /// (`s_*`-prefixed). Silent no-op when no tmux binary exists.
    #[arg(long, default_value_t = false)]
    pub cleanup_tmux: bool,
}

#[derive(Debug, Clone, Copy, Eq, PartialEq, ValueEnum)]
pub enum DoctorFormat {
    Text,
    Json,
}

#[derive(Debug, Clone, Eq, PartialEq)]
pub struct ResolvedBudPaths {
    pub base_dir: PathBuf,
    pub default_cwd: PathBuf,
    pub identity_file: PathBuf,
    pub terminal_base_dir: PathBuf,
    pub local: bool,
}

impl BudArgs {
    /// Resolved device display name: the explicit `--name`/`BUD_DEVICE_NAME`
    /// when set (trimmed), otherwise the machine's short hostname (the label
    /// before the first dot), otherwise `"bud"`.
    pub fn device_name(&self) -> String {
        if let Some(name) = self.name.as_deref() {
            let trimmed = name.trim();
            if !trimmed.is_empty() {
                return trimmed.to_string();
            }
        }
        short_hostname().unwrap_or_else(|| "bud".to_string())
    }

    pub fn resolved_paths(&self) -> ResolvedBudPaths {
        let launch_dir = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
        let local = self.local;
        let base_dir = self
            .base_dir
            .as_deref()
            .map(expand_cli_path)
            .unwrap_or_else(|| {
                if local {
                    launch_dir.join(".bud")
                } else {
                    expand_cli_path("~/.bud")
                }
            });
        let default_cwd = self.cwd.as_deref().map(expand_cli_path).unwrap_or_else(|| {
            if local {
                launch_dir.clone()
            } else {
                expand_cli_path("~")
            }
        });
        let identity_file = self
            .identity_file
            .as_deref()
            .map(expand_cli_path)
            .unwrap_or_else(|| base_dir.join("identity.json"));
        let terminal_base_dir = self
            .terminal_base_dir
            .as_deref()
            .map(expand_cli_path)
            .unwrap_or_else(|| base_dir.clone());

        ResolvedBudPaths {
            base_dir,
            default_cwd,
            identity_file,
            terminal_base_dir,
            local,
        }
    }
}

/// Load selected bud.env as defaults before Tokio starts. Explicit CLI and
/// shell settings win for interactive commands; managed startup clears inherited
/// Bud settings first, making the selected file authoritative there.
pub fn parse_with_defaults() -> anyhow::Result<BudArgs> {
    let initial = BudArgs::parse();
    let base = initial.resolved_paths().base_dir;
    for (key, value) in environment_defaults(&base)? {
        if std::env::var_os(&key).is_none() {
            std::env::set_var(key, value);
        }
    }
    Ok(BudArgs::parse())
}

pub(crate) fn environment_defaults(
    base: &std::path::Path,
) -> anyhow::Result<Vec<(String, String)>> {
    let content = match std::fs::read_to_string(base.join("bud.env")) {
        Ok(content) => content,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error.into()),
    };
    let mut vars = std::collections::BTreeMap::new();
    for (key, value) in crate::lifecycle::parse_env_file(&content) {
        // Selection is already made. Never let this file redirect it.
        if key == "BUD_BASE_DIR" || key == "BUD_LOCAL" {
            continue;
        }
        if key == "BUD_IDENTITY_FILE" || key == "BUD_TERMINAL_BASE_DIR" {
            let path = crate::instance::canonical_path(&expand_cli_path(&value))?;
            anyhow::ensure!(
                path.starts_with(crate::instance::canonical_path(base)?),
                "{key} in bud.env points outside the selected base"
            );
        }
        vars.insert(key, value);
    }
    Ok(vars.into_iter().collect())
}

fn expand_cli_path(path: &str) -> PathBuf {
    PathBuf::from(shellexpand::tilde(path).into_owned())
}

/// Short machine hostname: the label before the first dot (`mbp.local` →
/// `mbp`), `None` when unavailable or empty.
fn short_hostname() -> Option<String> {
    let full = nix::unistd::gethostname().ok()?;
    let full = full.to_string_lossy();
    let short = full.split('.').next().unwrap_or("").trim();
    if short.is_empty() {
        None
    } else {
        Some(short.to_string())
    }
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use super::BudArgs;

    fn args() -> BudArgs {
        BudArgs {
            server: "ws://127.0.0.1:3000/ws".into(),
            grpc_control_url: None,
            grpc_data_url: None,
            token: None,
            claim_id: None,
            name: Some("bud-test".into()),
            cwd: None,
            base_dir: None,
            local: false,
            identity_file: None,
            reconnect_base_sec: 1,
            terminal_enabled: false,
            terminal_base_dir: None,
            terminal_cols: 80,
            terminal_rows: 24,
            local_llm_ds4_url: None,
            local_llm_url: None,
            local_llm_ds4_context_tokens: 100_000,
            local_llm_ds4_max_output_tokens: 384_000,
            debug: false,
            command: None,
        }
    }

    #[test]
    fn env_defaults_cannot_redirect_state_and_last_assignment_wins() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("bud.env");
        std::fs::write(&path, "BUD_BASE_DIR='/wrong'\nBUD_LOCAL=true\nBUD_SERVER_URL='ws://first/ws'\nBUD_SERVER_URL='ws://last/ws'\n").unwrap();
        assert_eq!(
            super::environment_defaults(dir.path()).unwrap(),
            vec![("BUD_SERVER_URL".into(), "ws://last/ws".into())]
        );
        std::fs::write(
            &path,
            "BUD_IDENTITY_FILE='/another-instance/identity.json'\n",
        )
        .unwrap();
        assert!(super::environment_defaults(dir.path()).is_err());
    }

    #[test]
    fn device_name_prefers_explicit_name() {
        let mut args = args();
        args.name = Some("  my-box  ".into());
        assert_eq!(args.device_name(), "my-box");
    }

    #[test]
    fn device_name_falls_back_to_short_hostname() {
        let mut args = args();
        args.name = None;
        let resolved = args.device_name();
        assert!(!resolved.is_empty());
        assert!(!resolved.contains('.'), "short label only: {resolved}");
        assert_ne!(resolved, "bud-dev");

        // Blank explicit names fall through to the hostname too.
        args.name = Some("   ".into());
        assert_eq!(args.device_name(), resolved);
    }

    #[test]
    fn machine_mode_derives_paths_from_home_bud_dir() {
        let paths = args().resolved_paths();

        assert!(paths.base_dir.ends_with(".bud"));
        assert_eq!(paths.identity_file, paths.base_dir.join("identity.json"));
        assert_eq!(paths.terminal_base_dir, paths.base_dir);
        assert!(!paths.local);
    }

    #[test]
    fn local_mode_derives_base_dir_from_launch_directory() {
        let mut args = args();
        args.local = true;
        let launch_dir = std::env::current_dir().expect("current dir");
        let paths = args.resolved_paths();

        assert_eq!(paths.base_dir, launch_dir.join(".bud"));
        assert_eq!(paths.default_cwd, launch_dir);
        assert!(paths.local);
    }

    #[test]
    fn explicit_path_overrides_win() {
        let mut args = args();
        args.local = true;
        args.base_dir = Some("/tmp/bud-base".into());
        args.cwd = Some("/tmp/bud-work".into());
        args.identity_file = Some("/tmp/bud-identity.json".into());
        args.terminal_base_dir = Some("/tmp/bud-terminal".into());
        let paths = args.resolved_paths();

        assert_eq!(paths.base_dir, PathBuf::from("/tmp/bud-base"));
        assert_eq!(paths.default_cwd, PathBuf::from("/tmp/bud-work"));
        assert_eq!(paths.identity_file, PathBuf::from("/tmp/bud-identity.json"));
        assert_eq!(paths.terminal_base_dir, PathBuf::from("/tmp/bud-terminal"));
    }
}

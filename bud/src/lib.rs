pub mod app;
pub mod browser;
pub mod browser_cli;
pub mod claim;
pub mod cli;
pub mod cli_app;
pub mod cli_browser;
pub mod cli_contacts;
pub mod cli_content;
pub mod cli_data;
pub mod cli_integrations;
pub mod cli_web_view;
pub mod config;
mod content_client;
mod content_workspace;
pub mod doctor;
pub mod files;
pub mod grpc_control;
pub mod grpc_data;
pub mod identity;
pub mod instance;
pub mod lifecycle;
pub mod local_llm;
mod mirror;
pub mod proto_wire;
pub mod protocol;
pub mod proxy;
pub mod run;
pub mod terminal;
pub mod transport;
pub mod upgrade;
pub mod util;
pub mod version;

pub use config::{BrowserCommand, BudArgs, BudCommand, LlmCommand, ServiceCommand};
pub use util::setup_tracing;

pub async fn run(args: BudArgs) -> anyhow::Result<()> {
    use lifecycle::LifecyclePaths;

    if matches!(args.command, Some(BudCommand::Claim)) {
        identity::validate_server(&args.resolved_paths().identity_file, &args.server).await?;
        if identity::load_identity(&args.resolved_paths().identity_file)
            .await?
            .is_some()
        {
            println!("Bud is already claimed (existing identity preserved).");
            return Ok(());
        }
    }
    // Acquire before BudApp creates installation IDs, reconciles helpers or
    // opens transports. Claim and foreground run share the same state boundary.
    let _instance = if matches!(
        args.command,
        None | Some(BudCommand::Run) | Some(BudCommand::Claim)
    ) {
        let guard = instance::InstanceLock::acquire(&args)?;
        identity::validate_server(&args.resolved_paths().identity_file, &args.server).await?;
        Some(guard)
    } else {
        None
    };

    match args.command.clone() {
        Some(
            command @ (BudCommand::Context { .. }
            | BudCommand::Receipt { .. }
            | BudCommand::WebView { .. }
            | BudCommand::Web { .. }
            | BudCommand::Content { .. }
            | BudCommand::Thread { .. }
            | BudCommand::Automation { .. }
            | BudCommand::Google { .. }
            | BudCommand::Health { .. }
            | BudCommand::Source { .. }
            | BudCommand::App { .. }
            | BudCommand::Contacts { .. }
            | BudCommand::Location { .. }
            | BudCommand::Places { .. }
            | BudCommand::Browser(BrowserCommand::Exec(_) | BrowserCommand::Handoff(_))),
        ) => {
            let code = cli::run(command).await;
            if code != 0 {
                std::process::exit(code);
            }
            Ok(())
        }
        Some(BudCommand::Doctor(doctor_args)) => doctor::run_doctor(&args, &doctor_args).await,
        Some(BudCommand::Claim) => app::BudApp::new(args).await.claim_only().await,
        Some(BudCommand::Run) | None => app::BudApp::new(args).await.run().await,
        Some(BudCommand::Start) => lifecycle::start(&LifecyclePaths::resolve(&args)?),
        Some(BudCommand::Stop) => lifecycle::stop(&LifecyclePaths::resolve(&args)?),
        Some(BudCommand::Restart) => lifecycle::restart(&LifecyclePaths::resolve(&args)?),
        Some(BudCommand::Status) => {
            lifecycle::status(&LifecyclePaths::resolve(&args)?, &args).await
        }
        Some(BudCommand::Logs(logs_args)) => lifecycle::logs(
            &LifecyclePaths::resolve(&args)?,
            logs_args.lines,
            logs_args.follow,
        ),
        Some(BudCommand::Service(service_cmd)) => {
            let paths = LifecyclePaths::resolve(&args)?;
            match service_cmd {
                ServiceCommand::Install => lifecycle::service_install(&paths),
                ServiceCommand::Uninstall => lifecycle::service_uninstall(&paths),
            }
        }
        Some(BudCommand::Upgrade(upgrade_args)) => {
            upgrade::run_upgrade(
                &LifecyclePaths::resolve(&args)?,
                upgrade_args.check,
                upgrade_args.force,
            )
            .await
        }
        Some(BudCommand::Browser(browser_cmd)) => match browser_cmd {
            BrowserCommand::Exec(_) | BrowserCommand::Handoff(_) => {
                unreachable!("handled as a terminal command")
            }
            BrowserCommand::Prepare(prepare) => browser_cli::prepare(&args, &prepare).await,
            BrowserCommand::Status(status) => browser_cli::status(&args, &status).await,
            BrowserCommand::Remove(remove) => browser_cli::remove(&args, &remove),
        },
        Some(BudCommand::Llm(llm_cmd)) => {
            let paths = LifecyclePaths::resolve(&args)?;
            match llm_cmd {
                LlmCommand::Probe(probe_args) => {
                    lifecycle::llm_probe(
                        &paths,
                        &args,
                        probe_args.url,
                        probe_args.require_validated,
                    )
                    .await
                }
                LlmCommand::Enable(enable_args) => {
                    lifecycle::llm_enable(&paths, enable_args.url, enable_args.force).await
                }
                LlmCommand::Disable => lifecycle::llm_disable(&paths),
            }
        }
    }
}

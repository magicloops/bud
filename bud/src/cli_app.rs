//! Explicit installation commands. Only permission proposals cross the terminal socket.
use clap::Subcommand;
use serde_json::{json, Value};
use std::io::{Read, Write};
use std::process::Stdio;
use tokio::{io::AsyncWriteExt, process::Command};

#[derive(Clone, Debug, Subcommand)]
pub enum Source {
    /// Ask during a live human turn. Exit 5 means stop and wait for the owner.
    Request {
        #[arg(value_parser=["contacts","location","health"])]
        source: String,
        #[arg(long)]
        purpose: String,
        #[arg(long, value_parser=["always"])]
        level: Option<String>,
    },
}

impl Source {
    pub(crate) fn arguments(self) -> Value {
        let Self::Request {
            source,
            purpose,
            level,
        } = self;
        json!({ "source": source, "purpose": purpose, "level": level })
    }
}

#[derive(Clone, Debug, Subcommand)]
pub enum App {
    /// Request standing access. Supply app_label, purpose and data_access as JSON with --file -.
    Request {
        #[arg(long)]
        api_origin: String,
        #[arg(long, required_unless_present = "script", conflicts_with = "script")]
        site: Option<String>,
        /// Job without a web view. Sharing protections do not apply.
        #[arg(long)]
        script: bool,
    },
    /// Finish encrypted setup using public request_id, key_id, recipient_fingerprint and expires_at on stdin.
    Install,
    /// Read contacts using only the installed credential.
    Contacts {
        #[arg(long, global = true)]
        key_id: Option<String>,
        #[command(subcommand)]
        command: crate::cli_contacts::Command,
    },
    /// Read locations using only the installed credential.
    Location {
        #[arg(long, global = true)]
        key_id: Option<String>,
        #[command(subcommand)]
        command: crate::cli_data::Location,
    },
    /// Read workouts or sleep using only the installed credential.
    Health {
        #[arg(long, global = true)]
        key_id: Option<String>,
        #[command(subcommand)]
        command: crate::cli_data::Health,
    },
}

// The parser is shared with the terminal commands. Only advertise flags
// and limits that the narrower app API accepts.
pub(crate) fn app_help(group: clap::Command) -> clap::Command {
    group.mut_subcommands(|op| {
        let op = match op.get_name() {
            "get" => op.about("Read a current contact")
                .mut_arg("revision_id", |arg| arg.hide(true)),
            "sleep" => op.about("Sleep by local night in the requested window")
                .mut_arg("limit", |arg| arg.hide(true))
                .mut_arg("cursor", |arg| arg.hide(true)),
            "search" | "history" | "timeline" | "visits" | "workouts" =>
                op.mut_arg("limit", |arg| arg.help("Records per page (1-100)")),
            _ => op,
        };
        op.after_help("Use --installation NAME with an installed app credential. Include --key-id if multiple keys are installed. No running turn is needed. Use --file - for JSON arguments on stdin.")
    })
}

fn installation(name: &str) -> bool {
    (1..=80).contains(&name.len())
        && name
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
}

pub(crate) fn valid(op: &str, args: &Value) -> bool {
    let Some(map) = args.as_object() else {
        return false;
    };
    let title = |s: &Value, n| {
        s.as_str()
            .is_some_and(|s| !s.trim().is_empty() && s.encode_utf16().count() <= n)
    };
    match op {
        "source.request" => {
            map.keys()
                .all(|k| matches!(k.as_str(), "source" | "purpose" | "level"))
                && matches!(
                    args["source"].as_str(),
                    Some("contacts" | "location" | "health")
                )
                && (args["level"].is_null()
                    || (args["source"] == "location" && args["level"] == "always"))
                && title(&args["purpose"], 120)
        }
        "app.request" => {
            let dest = &args["destination"];
            map.len() == 4
                && title(&args["purpose"], 2000)
                && title(&args["app_label"], 120)
                && args["data_access"].is_object()
                && dest.as_object().is_some_and(|d| {
                    d.keys().all(|k| {
                        matches!(
                            k.as_str(),
                            "installation" | "public_key" | "proxied_site_id"
                        )
                    }) && d.get("proxied_site_id").is_none_or(|v| title(v, 128))
                })
                && dest["installation"].as_str().is_some_and(installation)
                && dest["public_key"]
                    .as_str()
                    .is_some_and(|s| s.len() <= 2048 && s.starts_with("-----BEGIN PUBLIC KEY-----"))
        }
        _ => false,
    }
}

fn stdin(file: Option<String>) -> Option<Value> {
    if file.as_deref() != Some("-") {
        return None;
    }
    let mut bytes = Vec::new();
    std::io::stdin().take(16385).read_to_end(&mut bytes).ok()?;
    if bytes.len() > 16384 {
        return None;
    }
    let value: Value = serde_json::from_slice(&bytes).ok()?;
    value.is_object().then_some(value)
}

fn query(op: &str, mut args: Value, key: Option<String>) -> Option<Value> {
    if args.get("revision_id").is_some() || args["limit"].as_u64().is_some_and(|n| n > 100) {
        return None;
    }
    let mut resource = match op {
        "contacts.search" => "contacts".to_owned(),
        "contacts.get" | "contacts.history" | "location.context" => {
            let id = args.as_object_mut()?.remove("contact_id")?;
            format!("contacts/{}", id.as_str()?)
        }
        "location.timeline" => "location".to_owned(),
        "location.visits" | "location.recent" | "health.workouts" => op.replace('.', "/"),
        "health.sleep" if args.get("limit").is_none() && args.get("cursor").is_none() => {
            "health/sleep".to_owned()
        }
        _ => return None,
    };
    if op == "contacts.history" {
        resource.push_str("/history");
    }
    if op == "location.context" {
        resource.push_str("/location-context");
    }
    Some(json!({"action":"query","resource":resource,"args":args,"key":key}))
}

// Embed the exact published backend helper. Only its public output or query
// results cross the pipe. Never forward a Node exception or a child diagnostic.
const HELPER: &str = concat!(
    include_str!("../../service/src/personal-data/app-key-backend.mjs"),
    r#"
try {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const x = JSON.parse(Buffer.concat(chunks));
  const app = x.action === 'initialize'
    ? new BudAppData({ appId: x.name, apiOrigin: x.origin })
    : await BudAppData.installed(x.name);
  const result = x.action === 'initialize' ? await app.initialize()
    : x.action === 'install' ? await app.install(x.args)
    : await app.queryInstalled(x.resource, x.args, x.key ?? undefined);
  if (x.action === 'install' && result.status !== 'installed') process.exit(3);
  process.stdout.write(JSON.stringify(result));
} catch (e) {
  process.exit(e.code === 'app_data_permission_denied' ? 3 :
    e.code === 'app_data_connection_failed' ? 6 :
    e.code === 'app_data_key_id_required' ? 2 : 4);
}
"#
);

async fn backend(input: Value) -> Result<Value, i32> {
    let mut child = Command::new("node")
        .args(["--input-type=module", "--eval", HELPER])
        .env_remove("NODE_OPTIONS")
        .env_remove("NODE_DEBUG")
        .env_remove("NODE_TLS_REJECT_UNAUTHORIZED")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(|_| 4)?;
    child
        .stdin
        .take()
        .ok_or(4)?
        .write_all(input.to_string().as_bytes())
        .await
        .map_err(|_| 4)?;
    let result = child.wait_with_output().await.map_err(|_| 6)?;
    if !result.status.success() {
        return Err(result
            .status
            .code()
            .filter(|n| matches!(n, 2 | 3 | 6))
            .unwrap_or(4));
    }
    serde_json::from_slice(&result.stdout).map_err(|_| 4)
}

async fn execute(
    command: App,
    name: Option<String>,
    file: Option<String>,
) -> Result<Option<Value>, i32> {
    let name = name.filter(|s| installation(s)).ok_or(2)?;
    let mut request = match command {
        App::Request {
            api_origin,
            site,
            script,
        } => {
            let mut args = stdin(file).ok_or(2)?;
            if script == site.is_some() || args.get("destination").is_some() {
                return Err(2);
            }
            let identity =
                backend(json!({"action":"initialize","name":name,"origin":api_origin})).await?;
            args["destination"] = json!({"installation":name,"public_key":identity["public_key"]});
            if let Some(id) = site {
                args["destination"]["proxied_site_id"] = json!(id);
            }
            if !valid("app.request", &args) {
                return Err(2);
            }
            return Ok(Some(args));
        }
        App::Install => json!({"action":"install","args":stdin(file).ok_or(2)?}),
        App::Contacts { command, key_id } => {
            let (op, args) = command.arguments(file).ok_or(2)?;
            query(op, json!(args), key_id).ok_or(2)?
        }
        App::Location { command, key_id } => {
            let (op, args) = command.arguments(file).ok_or(2)?;
            query(op, args, key_id).ok_or(2)?
        }
        App::Health { command, key_id } => {
            let (op, args) = command.arguments(file).ok_or(2)?;
            query(op, args, key_id).ok_or(2)?
        }
    };
    request["name"] = json!(name);
    let value = backend(request).await?;
    writeln!(std::io::stdout().lock(), "{value}").map_err(|_| 1)?;
    Ok(None)
}

pub(crate) async fn run(
    command: App,
    name: Option<String>,
    file: Option<String>,
    as_json: bool,
) -> Result<Option<Value>, i32> {
    match execute(command, name, file).await {
        Ok(result) => Ok(result),
        Err(exit) => {
            let next = match exit {
                2 => "Check --installation and arguments. Multiple installed keys require --key-id.",
                3 => "Access denied. Check the installation in Data.",
                6 => "Outcome unknown. Retry setup with the same public metadata or reconcile the read in Data.",
                _ => "Check Node 20+, the installation, API origin and connection.",
            };
            if as_json {
                eprintln!("{}", json!({"code":"app_failed","next":next}));
            } else {
                eprintln!("{next}");
            }
            Err(exit)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn app_help_only_describes_the_installed_api() {
        use clap::Parser;
        for (domain, op, excluded) in [
            ("contacts", "search", "1-200"),
            ("contacts", "get", "--revision-id"),
            ("health", "sleep", "--cursor"),
            ("location", "recent", "bud location"),
        ] {
            let help = crate::BudArgs::try_parse_from(["bud", "app", domain, op, "--help"])
                .unwrap_err()
                .to_string();
            assert!(help.contains("No running turn is needed"), "{help}");
            assert!(!help.contains(excluded), "{help}");
        }
    }

    #[test]
    fn app_routes_exclude_turn_only_operations() {
        assert_eq!(
            query("contacts.search", json!({}), None).unwrap()["resource"],
            "contacts"
        );
        assert_eq!(
            query("location.context", json!({"contact_id":"id"}), None).unwrap()["resource"],
            "contacts/id/location-context"
        );
        for (op, args) in [
            (
                "contacts.get",
                json!({"contact_id":"id","revision_id":"rev"}),
            ),
            ("places.save", json!({})),
            ("health.sleep", json!({"limit":1})),
        ] {
            assert!(query(op, args, None).is_none());
        }
        assert!(!installation("../other"));
        assert!(!valid(
            "source.request",
            &json!({"source":"health","purpose":"report","approve":true})
        ));
    }
}

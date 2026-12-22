//! Typed loopback targets for the private web view CLI.
use clap::Subcommand;
use serde::{Deserialize, Serialize};
use std::num::NonZeroU16;

const EXITS: &str = "Exits: 0 complete, 1 failed, 2 usage, 3 denied, 4 unavailable, 5 pending, 6 unknown. Check bud receipt before retrying an uncertain change.";

#[derive(Debug, Clone, Subcommand)]
pub enum Command {
    /// Check saved views across all states. An empty list does not reserve a port.
    #[command(after_help = format!("Example: bud web-view list --port 5173 --json\n{EXITS}"))]
    List {
        #[arg(long)]
        port: Option<NonZeroU16>,
        /// Continue unfiltered inventory from next_after.
        #[arg(long, conflicts_with = "port")]
        after: Option<String>,
    },
    /// Attach an existing HTTP server using a port or an explicit loopback URL.
    #[command(after_help = format!("Example: bud web-view open http://localhost:5173/dashboard --title Dashboard\n{EXITS}"))]
    Open {
        target: String,
        /// Name for a newly created view.
        #[arg(long)]
        title: Option<String>,
        /// Create a separate view for an explicitly chosen overlapping host.
        #[arg(long)]
        allow_distinct_host: bool,
    },
    /// Detach the current view. Leaves the site, its server and links intact.
    #[command(after_help = format!("Example: bud web-view close\n{EXITS}"))]
    Close,
    /// Disable this site and revoke guest links. Requires an active turn.
    #[command(after_help = format!("Example: bud web-view disable SITE_ID\n{EXITS}"))]
    Disable { site_id: String },
}

#[derive(Default, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Args {
    #[serde(skip_serializing_if = "Option::is_none")]
    target_port: Option<NonZeroU16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    after: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    target_host: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    allow_distinct_host: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    proxied_site_id: Option<String>,
}

impl Args {
    pub(crate) fn valid(&self, operation: &str) -> bool {
        if let Some(after) = &self.after {
            if operation != "web_view.list"
                || self.target_port.is_some()
                || after.is_empty()
                || after.len() > 128
                || !after
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
            {
                return false;
            }
        }
        if operation == "web_view.open" {
            return self.target_port.is_some()
                && self.proxied_site_id.is_none()
                && self
                    .target_host
                    .as_ref()
                    .is_none_or(|h| matches!(h.as_str(), "localhost" | "127.0.0.1" | "::1"))
                && (self.allow_distinct_host != Some(true) || self.target_host.is_some())
                && self.title.as_ref().is_none_or(|s| {
                    !s.trim().is_empty()
                        && s.chars().count() <= 120
                        && !s.chars().any(char::is_control)
                })
                && self.path.as_ref().is_some_and(|s| {
                    s.starts_with('/')
                        && !s.starts_with("//")
                        && s.len() <= 2048
                        && !s.contains('\\')
                        && !s.chars().any(char::is_control)
                });
        }
        if self.target_host.is_some()
            || self.allow_distinct_host.is_some()
            || self.path.is_some()
            || self.title.is_some()
        {
            return false;
        }
        match operation {
            "web_view.list" => self.proxied_site_id.is_none(),
            "web_view.close" => self.proxied_site_id.is_none() && self.target_port.is_none(),
            "web_view.disable" => {
                self.target_port.is_none()
                    && self
                        .proxied_site_id
                        .as_deref()
                        .and_then(|s| s.strip_prefix("site_"))
                        .is_some_and(|id| crate::cli::request_id(id).is_ok())
            }
            _ => false,
        }
    }
}

impl Command {
    pub(crate) fn arguments(self) -> Option<(&'static str, Args)> {
        let mut args = Args::default();
        let operation = match self {
            Self::List { port, after } => {
                args.after = after;
                args.target_port = port;
                "web_view.list"
            }
            Self::Close => "web_view.close",
            Self::Disable { site_id } => {
                args.proxied_site_id = Some(site_id);
                "web_view.disable"
            }
            Self::Open {
                target,
                title,
                allow_distinct_host,
            } => {
                // Validate the literal authority before any URL normalization.
                // Numeric aliases, userinfo and implicit ports are not accepted.
                let (port, path) = if let Some(rest) = target.strip_prefix("http://") {
                    let (authority, suffix) =
                        rest.split_at(rest.find(['/', '?', '#']).unwrap_or(rest.len()));
                    let (host, port) = authority.rsplit_once(':')?;
                    args.target_host = Some(
                        match host {
                            "[::1]" => "::1",
                            "localhost" | "127.0.0.1" => host,
                            _ => return None,
                        }
                        .to_owned(),
                    );
                    (
                        port,
                        if suffix.starts_with('/') {
                            suffix.to_owned()
                        } else {
                            format!("/{suffix}")
                        },
                    )
                } else {
                    (target.as_str(), "/".into())
                };
                if !port.bytes().all(|b| b.is_ascii_digit()) {
                    return None;
                }
                args.target_port = Some(port.parse().ok()?);
                args.path = Some(path);
                args.title = title;
                args.allow_distinct_host = Some(allow_distinct_host);
                "web_view.open"
            }
        };
        args.valid(operation).then_some((operation, args))
    }
}

#[derive(Debug, Serialize, Deserialize)]
pub(crate) struct WebOutput {
    action: String,
    #[serde(flatten)]
    fields: serde_json::Map<String, serde_json::Value>,
}

impl WebOutput {
    pub(crate) fn render(
        &self,
        operation: &str,
        as_json: bool,
        request_id: &str,
    ) -> Option<String> {
        if operation.strip_prefix("web_view.")? != self.action {
            return None;
        }
        let data = &self.fields;
        let text = match self.action.as_str() {
            "list" => {
                let sites = data.get("proxied_sites")?.as_array()?;
                let mut lines = Vec::new();
                for site in sites {
                    lines.push(format!(
                        "{}  {}:{}  {}  listener {}  {}",
                        site["proxied_site_id"].as_str()?.escape_default(),
                        site["target_host"].as_str()?.escape_default(),
                        site["target_port"].as_u64()?,
                        site["state"].as_str()?.escape_default(),
                        site["listener_state"].as_str()?.escape_default(),
                        site["display_name"].as_str()?.escape_default()
                    ));
                }
                if sites.is_empty() {
                    lines.push("No saved views found.".into());
                }
                if let Some(id) = data.get("web_view")?["proxied_site_id"].as_str() {
                    lines.push(format!("Attached: {}", id.escape_default()));
                }
                if let Some(next) = data.get("next_after")?.as_str() {
                    lines.push(format!(
                        "More: bud web-view list --after {}",
                        next.escape_default()
                    ));
                }
                lines.join("\n")
            }
            "open" => format!(
                "{}\nLocal: {} (listener {})",
                data.get("web_view")?["view_url"].as_str()?.escape_default(),
                data.get("local_url")?.as_str()?.escape_default(),
                data.get("proxied_site")?["listener_state"]
                    .as_str()?
                    .escape_default()
            ),
            "close" if data.get("detached")?.as_bool()? => {
                "Detached this thread's web view.".into()
            }
            "disable" if data.get("disabled")?.as_bool()? => format!(
                "Disabled {}.",
                data.get("proxied_site_id")?.as_str()?.escape_default()
            ),
            _ => return None,
        };
        if !as_json {
            return Some(text);
        }
        let mut value = serde_json::json!(self);
        value["request_id"] = serde_json::json!(request_id);
        Some(value.to_string())
    }
}

pub(crate) fn error(code: &str) -> Option<(i32, &str)> {
    Some(match code {
        "invalid_web_view" | "invalid_proxy_path" => (2, "Use a port or an explicit HTTP loopback URL. Run bud web-view open --help."),
        "proxied_site_overlap" => (1, "Check bud web-view list --port PORT. Reuse the saved host or confirm a separate view before using --allow-distinct-host."),
        "proxied_site_host_required" => (1, "Choose an explicit loopback URL for this port."),
        "web_view_changed" => (1, "The view changed. Check bud web-view list and the request receipt before acting again."),
        "web_view_not_attached" => (1, "There is no current view on the default machine."),
        "proxied_site_not_found" => (3, "Check the site ID on this Bud's default machine."),
        "web_view_attach_failed" => (1, "The attachment failed. Check the site and default machine."),
        "web_view_list_too_large" => (1, "Incomplete lookup. Filter by --port or inspect saved views in Bud. Do not assume the port is free."),
        "machine_offline" => (4, "Check the default machine's HTTP proxy connection and the receipt before retrying."),
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    fn open(target: &str) -> Option<Args> {
        Command::Open {
            target: target.into(),
            title: None,
            allow_distinct_host: false,
        }
        .arguments()
        .map(|(_, a)| a)
    }
    #[test]
    fn preserves_literal_hosts_and_selected_page() {
        assert_eq!(open("5173").unwrap().target_host, None);
        for host in ["127.0.0.1", "localhost", "[::1]"] {
            let args = open(&format!("http://{host}:80/app?x=1#tab")).unwrap();
            assert_eq!(args.target_host.unwrap(), host.trim_matches(['[', ']']));
            assert_eq!(args.path.unwrap(), "/app?x=1#tab");
            assert_eq!(args.target_port.unwrap().get(), 80);
        }
        for target in [
            "0",
            "65536",
            "http://localhost",
            "http://127.1:80",
            "http://::1:80",
            "https://localhost:80",
            "http://localhost:12//outside",
            "http://user@localhost:80",
            "http://localhost:80/\\evil",
            "http://example.org:80",
        ] {
            assert!(open(target).is_none(), "{target}");
        }
    }
}

//! Read-only contact commands. Filter data stays on stdin when --file - is used.
use clap::Subcommand;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::io::Read;

const HELP: &str = "Use --file - instead of flags or IDs to read a JSON object from stdin (up to 4 KiB). Use --json for pipelines. Requires a running Bud turn and an approved machine.\nExits: 0 complete page, 1 failure, 2 usage, 3 denied, 4 unavailable, 6 reply lost.";

#[derive(Debug, Clone, Subcommand)]
pub enum Command {
    /// Search permitted fields. Follow next_cursor with the same filters.
    #[command(after_help = format!("Example: bud contacts search --search Ada --visibility all --limit 20 --json\n{HELP}"))]
    Search {
        #[arg(long)]
        search: Option<String>,
        /// visible (default), hidden, or all.
        #[arg(long)]
        visibility: Option<String>,
        #[command(flatten)]
        page: Page,
    },
    /// Read a current contact or an exact revision of that contact.
    #[command(after_help = format!("Example: bud contacts get CONTACT_ID --revision-id REVISION_ID --json\n{HELP}"))]
    Get {
        contact_id: Option<String>,
        #[arg(long)]
        revision_id: Option<String>,
    },
    /// List observed revisions, including visibility changes.
    #[command(after_help = format!("Example: bud contacts history CONTACT_ID --limit 10 --json\n{HELP}"))]
    History {
        contact_id: Option<String>,
        #[command(flatten)]
        page: Page,
    },
}

#[derive(Debug, Clone, clap::Args)]
pub struct Page {
    /// Records per page (1-200, default 50).
    #[arg(long)]
    limit: Option<u16>,
    #[arg(long)]
    cursor: Option<String>,
}

#[derive(Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Args {
    #[serde(skip_serializing_if = "Option::is_none")]
    search: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    visibility: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    limit: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    cursor: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    contact_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    revision_id: Option<String>,
}

impl Args {
    pub(crate) fn valid(&self, op: &str) -> bool {
        let valid_id = |s: &str| crate::cli::request_id(s).is_ok();
        if self.limit.is_some_and(|n| !(1..=200).contains(&n))
            || self.cursor.as_ref().is_some_and(|s| {
                s.is_empty()
                    || s.len() > 512
                    || !s
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
            })
        {
            return false;
        }
        if op == "contacts.search" {
            return self.contact_id.is_none()
                && self.revision_id.is_none()
                && self
                    .search
                    .as_ref()
                    .is_none_or(|s| s.encode_utf16().count() <= 200 && !s.contains('\0'))
                && matches!(
                    self.visibility.as_deref(),
                    None | Some("visible" | "hidden" | "all")
                );
        }
        if self.search.is_some()
            || self.visibility.is_some()
            || !self.contact_id.as_deref().is_some_and(valid_id)
        {
            return false;
        }
        match op {
            "contacts.get" => {
                self.limit.is_none()
                    && self.cursor.is_none()
                    && self.revision_id.as_deref().is_none_or(valid_id)
            }
            "contacts.history" => self.revision_id.is_none(),
            _ => false,
        }
    }
}

impl Command {
    pub(crate) fn arguments(self, file: Option<String>) -> Option<(&'static str, Args)> {
        let (op, mut args) = match self {
            Self::Search {
                search,
                visibility,
                page,
            } => (
                "contacts.search",
                Args {
                    search,
                    visibility,
                    limit: page.limit,
                    cursor: page.cursor,
                    ..Args::default()
                },
            ),
            Self::Get {
                contact_id,
                revision_id,
            } => (
                "contacts.get",
                Args {
                    contact_id,
                    revision_id,
                    ..Args::default()
                },
            ),
            Self::History { contact_id, page } => (
                "contacts.history",
                Args {
                    contact_id,
                    limit: page.limit,
                    cursor: page.cursor,
                    ..Args::default()
                },
            ),
        };
        if let Some(path) = file {
            if path != "-" || json!(args) != json!({}) {
                return None;
            }
            let mut bytes = Vec::new();
            std::io::stdin()
                .lock()
                .take(4097)
                .read_to_end(&mut bytes)
                .ok()?;
            if bytes.len() > 4096 {
                return None;
            }
            args = serde_json::from_slice(&bytes).ok()?;
            // A null filter must not silently broaden a search.
            if serde_json::from_slice::<Value>(&bytes)
                .ok()?
                .as_object()?
                .values()
                .any(Value::is_null)
            {
                return None;
            }
        }
        // Disambiguate an empty search from the untagged web-view arguments.
        if op == "contacts.search" {
            args.search.get_or_insert_default();
        }
        args.valid(op).then_some((op, args))
    }
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Output {
    operation: String,
    data: Value,
    permission: Value,
    interpretation: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    collection: Option<Value>,
}

impl Output {
    pub(crate) fn render(&self, op: &str, as_json: bool, id: &str) -> Option<String> {
        if self.operation != op
            || !["contacts.", "location.", "places.", "health."]
                .iter()
                .any(|group| op.starts_with(group))
        {
            return None;
        }
        if as_json {
            let mut result = json!(self);
            result["request_id"] = json!(id);
            return Some(result.to_string());
        }
        // JSON quoting escapes control characters in untrusted contact text.
        let mut lines = vec![self.interpretation.clone()];
        if let Some(notes) = &self.collection {
            lines.push(format!("Collection · {notes}"));
        }
        if self.data.get("items").is_none() {
            lines.push(serde_json::to_string_pretty(&self.data).ok()?);
        } else {
            if op.starts_with("health.") {
                for key in [
                    "coverage",
                    "timezone",
                    "nights_without_records",
                    "selection_rule",
                ] {
                    if let Some(value) = self.data.get(key) {
                        lines.push(format!("{key} · {value}"));
                    }
                }
            }
            let rows = self.data["items"].as_array()?;
            lines.push(format!("{} records", rows.len()));
            lines.extend(rows.iter().map(Value::to_string));
            if let Some(cursor) = self.data["next_cursor"].as_str() {
                lines.push(format!("Next page · --cursor {cursor}"));
            }
        }
        Some(lines.join("\n"))
    }
}

pub(crate) fn error(code: &str) -> Option<(i32, &'static str)> {
    Some(match code {
        "contacts_invalid_arguments" => (
            2,
            "Check bud contacts help. Use --file - alone for JSON input.",
        ),
        "invalid_cursor" => (2, "Start the query again without a cursor."),
        "not_found" => (1, "Check the record ID, visibility and approved history."),
        "projection_too_large" => (
            1,
            "A record exceeds the reply limit. Narrow the request or approved fields.",
        ),
        "read_budget_exceeded" => (3, "The running turn reached its data limit. Stop reading."),
        "data_permission_required" | "source_off" => (
            3,
            "Ask the owner to review the required sources for this Bud and machine in Data sources.",
        ),
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn inputs_are_scoped_to_the_operation() {
        let args: Args = serde_json::from_value(json!({"search":"Ada","limit":200})).unwrap();
        assert!(args.valid("contacts.search"));
        assert!(!args.valid("contacts.history"));
        let args: Args = serde_json::from_value(json!({"visibility":"all","limit":201})).unwrap();
        assert!(!args.valid("contacts.search"));
        assert!(serde_json::from_value::<Args>(json!({"owner":"other"})).is_err());
    }
}

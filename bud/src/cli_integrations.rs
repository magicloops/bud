//! Delegation, automation management, public web research and staged Workspace operations. No provider credentials.
use clap::Subcommand;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::io::Read;

#[derive(Debug, Clone, Subcommand)]
pub enum Web {
    /// Find public pages. Verify snippets with web read.
    Search {
        query: String,
        #[arg(long = "domain")]
        domains: Vec<String>,
        #[arg(long, value_parser=clap::value_parser!(u16).range(1..=365))]
        recency_days: Option<u16>,
        #[arg(long, default_value_t=5, value_parser=clap::value_parser!(u8).range(1..=10))]
        limit: u8,
    },
    /// Open a public URL or result reference. Continue saved pages by code point.
    Read {
        url_or_reference: String,
        #[arg(long, default_value_t=0, value_parser=clap::value_parser!(u32).range(0..=262144))]
        start: u32,
        #[arg(long, default_value_t=8000, value_parser=clap::value_parser!(u16).range(1..=16000))]
        length: u16,
    },
}
impl Web {
    pub(crate) fn arguments(self) -> Option<(&'static str, Value)> {
        let (op, args) = match self {
            Self::Search {
                query,
                domains,
                recency_days,
                limit,
            } if !query.trim().is_empty() && query.len() <= 8000 && domains.len() <= 10 => {
                let mut args = json!({"query":query,"domains":domains,"limit":limit});
                if let Some(days) = recency_days {
                    args["recency_days"] = json!(days);
                }
                ("web.search", args)
            }
            Self::Read {
                url_or_reference,
                start,
                length,
            } if !url_or_reference.is_empty() && url_or_reference.len() <= 16384 => (
                "web.read",
                json!({"url_or_reference":url_or_reference,"start":start,"length":length}),
            ),
            _ => return None,
        };
        valid(op, &args).then_some((op, args))
    }
}

#[derive(Debug, Clone, Subcommand)]
pub enum Google {
    /// List approved identities for one service.
    Accounts {
        #[arg(value_parser=["calendar","gmail","drive"])]
        service: String,
    },
    /// List calendars.
    Calendars,
    /// List events in a reviewed date range.
    Events,
    /// Get one event.
    Event,
    /// Search matching Gmail threads.
    Threads,
    /// Read one Gmail thread.
    Thread,
    /// Read one Gmail message.
    Message,
    /// List drafts.
    Drafts,
    /// Read one draft.
    Draft,
    /// List Gmail labels.
    Labels,
    /// Read selected Drive file metadata.
    File,
    /// Propose a new plain-text Gmail draft.
    CreateDraft,
    /// Propose adding or removing a star.
    Star,
    /// Continue a reviewed request in the original live turn.
    Resume {
        #[arg(value_parser=crate::cli::request_id)]
        request_id: String,
    },
}
impl Google {
    pub(crate) fn arguments(self, file: Option<String>) -> Option<(&'static str, Value)> {
        let op = match self {
            Self::Accounts { service } => {
                return file
                    .is_none()
                    .then(|| ("google.accounts", json!({"service":service})))
            }
            Self::Resume { request_id } => {
                return file
                    .is_none()
                    .then(|| ("google.resume", json!({"request_id":request_id})))
            }
            Self::Calendars => "google.calendars",
            Self::Events => "google.events",
            Self::Event => "google.event",
            Self::Threads => "google.threads",
            Self::Thread => "google.thread",
            Self::Message => "google.message",
            Self::Drafts => "google.drafts",
            Self::Draft => "google.draft",
            Self::Labels => "google.labels",
            Self::File => "google.file",
            Self::CreateDraft => "google.create-draft",
            Self::Star => "google.star",
        };
        file_arguments(op, file?)
    }
}

#[derive(Debug, Clone, Subcommand)]
pub enum Automation {
    /// Show this thread's rules by default. Supply {"scope":"all"} for all.
    List,
    /// Read a rule by automation_id.
    Get,
    /// Read deliveries by automation_id, optional limit and cursor.
    History,
    /// Save an inactive draft with name and instruction.
    CreateDraft,
    /// Replace definition using automation_id and expected_version.
    UpdateDraft,
    /// Pause at expected_version with cancel_pending and cancel_active.
    Pause,
    /// Request owner review of automation_id at expected_version.
    RequestActivation,
    /// Request separate owner review for a bounded contact selection.
    RequestExistingContacts,
}

impl Automation {
    pub(crate) fn arguments(self, file: Option<String>) -> Option<(&'static str, Value)> {
        let op = match self {
            Self::List if file.is_none() => return Some(("automation.list", json!({}))),
            Self::List => "automation.list",
            Self::Get => "automation.get",
            Self::History => "automation.history",
            Self::CreateDraft => "automation.create-draft",
            Self::UpdateDraft => "automation.update-draft",
            Self::Pause => "automation.pause",
            Self::RequestActivation => "automation.request-activation",
            Self::RequestExistingContacts => "automation.request-existing-contacts",
        };
        file_arguments(op, file?)
    }
}

#[derive(Debug, Clone, Subcommand)]
pub enum Thread {
    /// List Buds, machines and recent listed threads.
    ListBuds,
    /// Start a task. Optional bud, context, machines, name, title, model, stop_with_me.
    Start,
    /// Send text to a thread or start a thread on a Bud.
    Send,
    /// Get results or register delivery for threads, until all or first.
    Wait,
    /// Stop a thread and its linked work.
    Stop,
}

impl Thread {
    pub(crate) fn arguments(self, file: Option<String>) -> Option<(&'static str, Value)> {
        let op = match self {
            Self::ListBuds if file.is_none() => return Some(("thread.list-buds", json!({}))),
            Self::ListBuds => "thread.list-buds",
            Self::Start => "thread.start",
            Self::Send => "thread.send",
            Self::Wait => "thread.wait",
            Self::Stop => "thread.stop",
        };
        file_arguments(op, file?)
    }
}

fn file_arguments(op: &'static str, path: String) -> Option<(&'static str, Value)> {
    let input: Box<dyn Read> = if path == "-" {
        Box::new(std::io::stdin())
    } else {
        Box::new(std::fs::File::open(path).ok()?)
    };
    let mut bytes = Vec::new();
    input.take(61441).read_to_end(&mut bytes).ok()?;
    if bytes.len() > 61440 {
        return None;
    }
    let args = serde_json::from_slice(&bytes).ok()?;
    valid(op, &args).then_some((op, args))
}
pub(crate) fn valid(op: &str, args: &Value) -> bool {
    matches!(
        op,
        "web.search"
            | "web.read"
            | "google.accounts"
            | "google.calendars"
            | "google.events"
            | "google.event"
            | "google.threads"
            | "google.thread"
            | "google.message"
            | "google.drafts"
            | "google.draft"
            | "google.labels"
            | "google.file"
            | "google.create-draft"
            | "google.star"
            | "google.resume"
            | "thread.list-buds"
            | "thread.start"
            | "thread.send"
            | "thread.wait"
            | "thread.stop"
            | "automation.list"
            | "automation.get"
            | "automation.history"
            | "automation.create-draft"
            | "automation.update-draft"
            | "automation.pause"
            | "automation.request-activation"
            | "automation.request-existing-contacts"
    ) && args.is_object()
        && args.to_string().len() <= 61440
}

#[derive(Debug, Deserialize, Serialize)]
pub(crate) struct Output {
    kind: String,
    operation: String,
    #[serde(flatten)]
    data: serde_json::Map<String, Value>,
}
impl Output {
    pub(crate) fn render(&self, op: &str, as_json: bool, id: &str) -> Option<String> {
        if !matches!((self.kind.as_str(),op.split_once('.')?),("web_retrieval",("web",name))|("thread",("thread",name))|("automation",("automation",name))|("google",("google",name)) if name==self.operation)
            || self.data.get("ok")? != true
        {
            return None;
        }
        let mut output = json!(self);
        output["request_id"] = json!(id);
        let text = if as_json {
            output.to_string()
        } else {
            serde_json::to_string_pretty(&output).ok()?
        };
        // Never emit terminal controls, even from an untrusted title or page.
        Some(
            text.chars()
                .map(|c| {
                    if (c.is_control() && c != '\n')
                        || matches!(c,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}')
                    {
                        format!("\\u{:04x}", c as u32)
                    } else {
                        c.to_string()
                    }
                })
                .collect(),
        )
    }
}
pub(crate) fn error(code: &str) -> Option<(i32, &'static str)> {
    Some(match code {
        "invalid_thread" => (
            2,
            "Check the JSON input, model and target in the delegation skill.",
        ),
        "thread_not_found" | "bud_not_found" | "invocation_not_found" => {
            (3, "Check the target with bud thread list-buds.")
        }
        "nothing_to_wait_for" => (
            2,
            "Send work first or supply an invocation on the named thread.",
        ),
        "machine_not_granted" => (3, "Use only machines granted to this Bud."),
        "depth_limit" | "live_thread_limit" => {
            (3, "Finish existing work before delegating further.")
        }
        "self_send" | "self_wait" | "self_stop" => (
            2,
            "Choose a different thread outside the calling thread's stop chain.",
        ),
        "fork_requires_same_bud" => (2, "Fork on the current Bud."),
        "thread_too_large" => (3, "Request fewer results at once."),
        "invalid_automation" => (
            2,
            "Check the JSON object, required fields and --file input.",
        ),
        "automation_conflict" => (
            3,
            "Reload the rule and review the current version before making changes.",
        ),
        "automation_too_large" => (3, "Narrow the query or lower the history limit."),
        "invalid_input" | "invalid_url" | "invalid_offset" => {
            (2, "Check arguments, public URL or saved page offset.")
        }
        "request_budget_exhausted" | "storage_quota" => {
            (3, "Web research budget reached. Stop requesting pages.")
        }
        "reference_unavailable" => (3, "Use a current reference from this thread."),
        "execution_changed" | "google_denied" => {
            (3, "Check the original turn and approved access.")
        }
        "web_unavailable" => (4, "Web retrieval is disabled or unconfigured."),
        "google_unavailable" => (4, "Google CLI delivery is not enabled for this service."),
        "web_retrieval_failed"
        | "provider_unavailable"
        | "timeout"
        | "rate_limited"
        | "invalid_response"
        | "response_too_large"
        | "extraction_failed" => (4, "Could not retrieve this page. No automatic retry."),
        "outcome_unknown" => (6, "Check the receipt. Do not repeat automatically."),
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn page_output_is_bound_and_escaped() {
        let out:Output=serde_json::from_value(json!({"kind":"web_retrieval","operation":"read","ok":true,"text":"\u{1b}]0;bad\u{7}\u{9b}🙂"})).unwrap();
        let text = out.render("web.read", true, "id").unwrap();
        assert!(!text.chars().any(char::is_control));
        assert_eq!(
            serde_json::from_str::<Value>(&text).unwrap()["text"],
            out.data["text"]
        );
        assert!(out.render("web.search", true, "id").is_none());
        assert!(out.render("google.read", true, "id").is_none());
        assert!(!valid("google.send", &json!({})));
    }
}

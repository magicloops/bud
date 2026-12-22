//! Terminal IPC for Bud content. The service validates the resulting tree.
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::Deserialize;
use serde_json::Value;
use std::collections::HashSet;

pub(crate) const MAX_REQUEST: usize = 3 * 1024 * 1024;
const MAX_BATCH: usize = 1024 * 1024;
pub(crate) const MAX_FILE: usize = 256 * 1024;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Read {
    commit: Option<String>,
    path: Option<String>,
    offset: Option<usize>,
    hold: Option<bool>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Publish {
    expected_parent: Value,
    expected_context: String,
    summary: String,
    changes: Vec<Change>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Change {
    path: String,
    content_base64: Value,
    executable: Option<bool>,
}

pub(crate) fn revision(value: &str) -> bool {
    value.len() == 40
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
}

use crate::mirror::valid_path;

pub(crate) fn valid(op: &str, args: Value) -> bool {
    match op {
        "content.read" => serde_json::from_value::<Read>(args).is_ok_and(|r| {
            r.commit.as_deref().is_none_or(revision)
                && r.path.as_deref().is_none_or(valid_path)
                && r.offset.unwrap_or(0) <= MAX_FILE
                && (r.offset.unwrap_or(0) == 0 || r.commit.is_some())
                && (!r.hold.unwrap_or(false) || (r.commit.is_none() && r.path.is_none()))
        }),
        "content.publish" => serde_json::from_value::<Publish>(args).is_ok_and(|p| {
            if !(p.expected_parent.is_null() || p.expected_parent.as_str().is_some_and(revision))
                || p.expected_context.len() != 64
                || !p
                    .expected_context
                    .bytes()
                    .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
                || p.summary.trim().is_empty()
                || p.summary.contains('\0')
                || p.summary.encode_utf16().count() > 200
                || !(1..=1000).contains(&p.changes.len())
            {
                return false;
            }
            let mut seen = HashSet::new();
            let mut total = 0;
            p.changes.iter().all(|change| {
                if !valid_path(&change.path) || !seen.insert(&change.path) {
                    return false;
                }
                match (&change.content_base64, change.executable) {
                    (Value::Null, None) => true,
                    (Value::String(encoded), Some(executable)) => {
                        STANDARD.decode(encoded).is_ok_and(|bytes| {
                            total += bytes.len();
                            bytes.len() <= MAX_FILE
                                && total <= MAX_BATCH
                                && (change.path != "BUD.md"
                                    || (!executable && bytes.len() <= 24 * 1024))
                                && !bytes.contains(&0)
                                && std::str::from_utf8(&bytes).is_ok()
                        })
                    }
                    _ => false,
                }
            })
        }),
        _ => false,
    }
}

pub(crate) fn error(code: &str) -> bool {
    matches!(
        code,
        "invalid_content"
            | "stale_parent"
            | "invalid_offset"
            | "unknown_revision"
            | "invalid_path"
            | "file_not_found"
            | "no_change"
            | "content_missing"
            | "bud_not_found"
            | "file_too_large"
            | "not_text"
            | "too_many_files"
            | "too_many_skills"
            | "invalid_skill"
            | "catalog_too_large"
    )
}

use crate::content_client::Client;
use crate::content_workspace::{changed, Draft, Tree};
use anyhow::{bail, ensure, Context, Result};
use serde_json::json;
use std::ffi::OsString;
use std::io::Write;
use std::os::fd::AsFd;
use std::path::PathBuf;
use std::process::Stdio;
use std::time::Duration;

#[derive(Debug, Clone, clap::Subcommand)]
pub enum Command {
    /// List published files or write one complete UTF-8 file to stdout.
    Read {
        path: Option<String>,
        #[arg(long)]
        commit: Option<String>,
    },
    /// Print a new private draft directory. cd into it to review or publish.
    Checkout,
    /// Compare this draft with its saved base offline.
    Status,
    /// Show text and executable changes offline.
    Diff,
    /// Submit this checkout once against its exact base.
    Publish {
        #[arg(short = 'm', long)]
        summary: String,
    },
    /// Run PROGRAM in a new draft and publish changes on exit zero.
    Edit {
        #[arg(short = 'm', long)]
        summary: String,
        #[arg(last=true,required=true,num_args=1..)]
        argv: Vec<OsString>,
    },
}

type Output = (Value, String);

fn review(draft: &Draft, files: &Tree, diff: bool) -> Result<Output> {
    let mut changes = vec![];
    let mut out = String::new();
    let pending = draft.pending()?;
    if let Some(id) = &pending {
        out.push_str(&format!(
            "Unresolved publication. Check bud receipt {id} before reconciling.\n"
        ));
    }
    for path in changed(draft.files(), files) {
        let old = draft.files().get(path);
        let new = files.get(path);
        let status = if old.is_none() {
            "added"
        } else if new.is_none() {
            "deleted"
        } else {
            "modified"
        };
        let mode = |x: Option<&crate::content_workspace::Source>| {
            x.map(|f| if f.executable { "100755" } else { "100644" })
                .unwrap_or("-")
        };
        let mut description = format!("{status} {path}");
        if mode(old) != mode(new) {
            description.push_str(&format!(" ({} -> {})", mode(old), mode(new)));
        }
        out.push_str(&format!("{description}\n"));
        let mut item =
            json!({"path":path,"status":status,"old_mode":mode(old),"new_mode":mode(new)});
        if diff {
            let before = old.map_or("", |f| f.text.as_str());
            let after = new.map_or("", |f| f.text.as_str());
            let patch = similar::TextDiff::configure()
                .timeout(Duration::from_millis(100))
                .diff_lines(before, after)
                .unified_diff()
                .header(&format!("a/{path}"), &format!("b/{path}"))
                .to_string();
            ensure!(
                out.len() + patch.len() <= 8 * 1024 * 1024,
                "diff exceeds 8 MiB. Inspect individual files."
            );
            out.push_str(&patch);
            item["diff"] = json!(patch);
        }
        changes.push(item);
    }
    if out.is_empty() {
        out.push_str("Clean\n");
    }
    Ok((
        json!({"draft":draft.work,"commit":draft.parent(),"changes":changes,"pending_request_id":pending}),
        out,
    ))
}

fn batch(base: &Tree, files: &Tree) -> Result<Vec<Value>> {
    let mut total = 0;
    let mut changes = vec![];
    for path in changed(base, files) {
        let change = if let Some(file) = files.get(path) {
            total += file.text.len();
            ensure!(
                total <= MAX_BATCH,
                "replacements exceed 1 MiB. Split the change."
            );
            json!({"path":path,"content_base64":STANDARD.encode(&file.text),"executable":file.executable})
        } else {
            json!({"path":path,"content_base64":null})
        };
        changes.push(change);
    }
    Ok(changes)
}

async fn checkout(client: &mut Client, editing: bool) -> Result<(Draft, String)> {
    let listing = client.listing(None, true, editing).await?;
    let socket =
        PathBuf::from(std::env::var_os(crate::cli::SOCKET_ENV).context("missing CLI socket")?);
    let parent = socket
        .parent()
        .context("missing socket directory")?
        .canonicalize()?;
    let draft = Draft::create(
        &parent,
        listing.scope,
        listing.commit,
        listing.root.as_deref(),
        &listing.files,
    )?;
    client.draft = Some(draft.work.clone());
    Ok((draft, listing.context_id))
}

async fn child(draft: &Draft, argv: Vec<OsString>) -> Result<()> {
    use tokio::signal::unix::{signal, SignalKind};
    let mut interrupt = signal(SignalKind::interrupt())?;
    let mut terminate = signal(SignalKind::terminate())?;
    let mut process = tokio::process::Command::new(&argv[0])
        .args(&argv[1..])
        .current_dir(&draft.work)
        .stdout(Stdio::from(std::io::stderr().as_fd().try_clone_to_owned()?))
        .kill_on_drop(true)
        .spawn()
        .context("start local editor")?;
    let status = tokio::select! {
        biased;
        _=interrupt.recv()=>bail!("editor interrupted"),
        _=terminate.recv()=>bail!("editor terminated"),
        status=process.wait()=>status?,
    };
    ensure!(status.success(), "editor failed ({status})");
    Ok(())
}

async fn submit(
    client: &mut Client,
    summary: String,
    argv: Option<Vec<OsString>>,
) -> Result<Output> {
    if summary.trim().is_empty() || summary.contains('\0') || summary.encode_utf16().count() > 200 {
        client.code = "invalid_input".into();
        bail!("supply a summary of 1 to 200 characters");
    }
    let temporary = argv.is_some();
    let (mut draft, context, _lock) = if let Some(argv) = argv {
        let (draft, context) = checkout(client, true).await?;
        let lock = draft.lock()?;
        let now = client.current().await?;
        now.check_publish(client, Some(&draft))?;
        ensure!(
            now.context_id == context,
            "terminal context changed before editing"
        );
        client.id = None;
        child(&draft, argv).await?;
        (draft, context, lock)
    } else {
        let cwd = std::env::current_dir()?;
        let draft = Draft::find(&cwd)?;
        client.draft = Some(draft.work.clone());
        let lock = draft.lock()?;
        // Another publisher may have advanced the base before we acquired the lock.
        let draft = Draft::find(&cwd)?;
        if let Some(id) = draft.pending()? {
            client.code = "UNKNOWN".into();
            client.id = Some(id);
            bail!("unresolved publication");
        }
        let now = client.current().await?;
        now.check_publish(client, Some(&draft))?;
        (draft, now.context_id, lock)
    };
    client.id = None;
    let files = draft.snapshot()?;
    let changes = batch(draft.files(), &files)?;
    let (mut result, mut text) = if changes.is_empty() {
        (
            json!({"unchanged":true,"commit":draft.parent()}),
            "Unchanged\n".to_string(),
        )
    } else {
        let args = json!({"expected_context":context,"expected_parent":draft.parent(),"changes":changes,"summary":summary});
        let result = client.publish(&draft, args).await?;
        let commit = result["commit"].as_str().context("missing confirmation")?;
        let request_id = client.id.as_deref().context("missing publication ID")?;
        let text = format!("Published {commit} (request {request_id})\n");
        draft
            .advance(commit.to_string(), files)
            .context("save confirmed base")?;
        client.code.clear();
        (result, text)
    };
    if temporary && draft.cleanup().is_err() {
        result["draft"] = json!(draft.work);
        text.push_str(&format!("Retained draft: {}\n", draft.work.display()));
    }
    Ok((result, text))
}

async fn execute(command: Command, client: &mut Client) -> Result<Output> {
    match command {
        Command::Read {
            path: Some(path),
            commit,
        } => client.file(path, commit).await,
        Command::Read { path: None, commit } => {
            let page = client.listing(commit, false, false).await?;
            let text = page
                .files
                .iter()
                .map(|file| format!("{}\n", file.path))
                .collect();
            Ok((json!({"commit":page.commit,"files":page.files}), text))
        }
        Command::Checkout => {
            let (draft, _) = checkout(client, false).await?;
            Ok((
                json!({"commit":draft.parent(),"draft":draft.work}),
                format!("{}\n", draft.work.display()),
            ))
        }
        Command::Status | Command::Diff => {
            let draft = Draft::find(&std::env::current_dir()?)?;
            client.draft = Some(draft.work.clone());
            review(&draft, &draft.snapshot()?, matches!(command, Command::Diff))
        }
        Command::Publish { summary } => submit(client, summary, None).await,
        Command::Edit { summary, argv } => submit(client, summary, Some(argv)).await,
    }
}

pub(crate) async fn run(command: Command, as_json: bool) -> i32 {
    let mut client = Client::default();
    match execute(command, &mut client).await {
        Ok((value, text)) => {
            let output = if as_json { format!("{value}\n") } else { text };
            if std::io::stdout()
                .lock()
                .write_all(output.as_bytes())
                .is_ok()
            {
                0
            } else {
                1
            }
        }
        Err(error) => {
            let code = if client.code.is_empty() {
                "content_failed"
            } else {
                &client.code
            };
            let (exit, next) = match code {
                "UNKNOWN" => (
                    6,
                    format!(
                        "Check bud receipt {} and reconcile in a fresh checkout. Do not replay.",
                        client.id.as_deref().unwrap_or_default()
                    ),
                ),
                "UNAVAILABLE" => (4, format!("{error:#}")),
                "DENIED" => (3, format!("{error:#}")),
                "invalid_input" | "invalid_path" => (2, format!("{error:#}")),
                _ => (1, format!("{error:#}")),
            };
            if as_json {
                eprintln!(
                    "{}",
                    json!({"code":code,"next":next,"request_id":client.id,"draft":client.draft,"head":client.head})
                );
            } else {
                eprintln!("{code}: {next}");
                if let Some(id) = client.id {
                    eprintln!("Request: {id}");
                }
                if let Some(head) = client.head {
                    eprintln!("Current head: {head}");
                }
                if let Some(path) = client.draft {
                    eprintln!("Draft: {}", path.display());
                }
            }
            exit
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn always_pin_continuations_and_bound_the_decoded_batch() {
        assert!(valid("content.read", json!({"hold":true})));
        assert!(!valid("content.read", json!({"offset":1})));
        assert!(valid(
            "content.read",
            json!({"offset":1, "commit":"a".repeat(40)})
        ));
        let changes: Vec<_> = (0..4)
            .map(|i| {
                json!({"path":format!("skills/test/{i}"),
            "content_base64":STANDARD.encode(vec![1; MAX_FILE]), "executable":false})
            })
            .collect();
        let mut input = json!({"expected_context":"b".repeat(64),"expected_parent":null,"summary":"test","changes":changes});
        assert!(valid("content.publish", input.clone()));
        input["changes"]
            .as_array_mut()
            .unwrap()
            .push(json!({"path":"BUD.md","content_base64":"YQ==","executable":false}));
        assert!(!valid("content.publish", input));
        assert!(!valid(
            "content.publish",
            json!({"summary":"x","changes":[{"path":"BUD.md","content_base64":null}]})
        ));
    }
}

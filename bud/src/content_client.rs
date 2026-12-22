//! Bounded content IPC. No socket is held while an editor runs.
use crate::cli::{self, MAX_RESPONSE, VERSION};
use crate::cli_content::{revision, valid, MAX_FILE, MAX_REQUEST};
use crate::content_workspace::{Draft, Entry, Scope};
use anyhow::{bail, ensure, Context, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashSet;
use std::path::PathBuf;
use std::time::Duration;
use tokio::{io::AsyncWriteExt, time::timeout};

#[derive(Default)]
pub struct Client {
    pub code: String,
    pub id: Option<String>,
    pub head: Option<String>,
    pub draft: Option<PathBuf>,
}

#[derive(Deserialize)]
pub struct Page {
    pub commit: Option<String>,
    pub context_id: String,
    pub scope: Scope,
    can_publish: bool,
    mirror_state: String,
    pub root: Option<PathBuf>,
    offset: usize,
    next_offset: Option<usize>,
    pub files: Vec<Entry>,
}

impl Page {
    pub fn check_publish(&self, client: &mut Client, draft: Option<&Draft>) -> Result<()> {
        if !self.can_publish || draft.is_some_and(|d| d.scope() != &self.scope) {
            client.code = "DENIED".into();
            bail!("publish in the original terminal during an active human or agent turn");
        }
        Ok(())
    }
}

impl Client {
    async fn request(&mut self, args: Value, draft: Option<&Draft>) -> Result<Value> {
        let op = if draft.is_some() {
            "content.publish"
        } else {
            "content.read"
        };
        self.id = None;
        self.code = "invalid_input".into();
        ensure!(valid(op, args.clone()), "invalid {op} arguments");
        let request = json!({"version":VERSION,"operation":op,"args":args});
        let limit = if draft.is_some() { MAX_REQUEST } else { 4096 };
        ensure!(
            serde_json::to_vec(&request)?.len() <= limit,
            "request too large"
        );
        self.code = "UNAVAILABLE".into();
        let response = timeout(Duration::from_secs(70), async {
            let mut socket = cli::connect().await.context("connect to the Bud daemon")?;
            cli::write_frame(&mut socket, &request, limit).await?;
            let (mut reply, _): (Value, _) = cli::read_frame(&mut socket, MAX_RESPONSE).await?;
            ensure!(reply["version"] == VERSION, "check Bud CLI version");
            if let Some(draft) = draft {
                if reply.get("code").is_none() {
                    let id = cli::request_id(reply["request_id"].as_str().unwrap_or_default())
                        .map_err(anyhow::Error::msg)?;
                    draft
                        .remember(&id)
                        .context("save the request ID before publication")?;
                    self.id = Some(id);
                    self.code = "UNKNOWN".into();
                    socket.write_u8(1).await?;
                    (reply, _) = cli::read_frame(&mut socket, MAX_RESPONSE).await?;
                    ensure!(
                        reply["version"] == VERSION
                            && (reply["request_id"].as_str() == self.id.as_deref()
                                || (reply["request_id"].is_null()
                                    && matches!(
                                        reply["code"].as_str(),
                                        Some("DENIED" | "UNAVAILABLE")
                                    ))),
                        "inconsistent publication response"
                    );
                } else {
                    ensure!(reply["code"].is_string(), "missing publication handshake");
                }
            }
            Ok::<_, anyhow::Error>(reply)
        })
        .await
        .context("Bud command timed out")??;
        if self.id.is_none() {
            self.id = response["request_id"].as_str().map(String::from);
        }
        if let Some(code) = response["code"].as_str() {
            if let Some(draft) = draft {
                if self.code == "UNKNOWN" {
                    ensure!(
                        matches!(code, "DENIED" | "UNAVAILABLE") || crate::cli_content::error(code),
                        "unconfirmed publication"
                    );
                    draft.clear()?;
                }
            }
            if code == "UNKNOWN" && draft.is_none() {
                self.code = "UNAVAILABLE".into();
                bail!("content read interrupted. Check the connection and read again.");
            }
            self.code = code.into();
            self.head = response["head"].as_str().map(String::from);
            bail!(
                "{}",
                match code {
                    "stale_parent" => "review the diff and reconcile in a fresh checkout",
                    "DENIED" => "check the original terminal, current turn and machine grant",
                    "UNAVAILABLE" => "check the daemon and service connection",
                    _ => "check the revision and content, then review the draft",
                }
            );
        }
        let mut result = response["result"].clone();
        ensure!(
            result["kind"] == "content"
                && result["ok"] == true
                && result["operation"] == op.strip_prefix("content.").unwrap()
                && result.get("commit").is_some()
                && (result["commit"].as_str().is_some_and(revision)
                    || (draft.is_none() && result["commit"].is_null())),
            "invalid service response"
        );
        if draft.is_none() {
            self.code.clear();
        }
        result["request_id"] = json!(self.id);
        Ok(result)
    }

    async fn page(&mut self, args: Value, previous: Option<&Page>) -> Result<Page> {
        let expected = args["commit"].as_str().map(String::from);
        let offset = args["offset"].as_u64().unwrap_or_default() as usize;
        let page: Page = serde_json::from_value(self.request(args, None).await?)?;
        if let Some(previous) = previous {
            ensure!(
                previous.scope == page.scope && previous.context_id == page.context_id,
                "terminal context changed"
            );
        }
        ensure!(
            expected.is_none_or(|c| Some(c) == page.commit)
                && page.offset == offset
                && page.files.len() <= 128
                && offset + page.files.len() <= 500
                && (page.commit.is_some() || page.files.is_empty())
                && page
                    .next_offset
                    .is_none_or(|n| n > offset && n == offset + page.files.len() && n < 500),
            "inconsistent manifest page"
        );
        Ok(page)
    }

    pub async fn current(&mut self) -> Result<Page> {
        self.page(json!({}), None).await
    }

    pub async fn listing(
        &mut self,
        commit: Option<String>,
        hold: bool,
        editing: bool,
    ) -> Result<Page> {
        let args = if hold {
            json!({"hold":true})
        } else if commit.is_some() {
            json!({"commit":commit})
        } else {
            json!({})
        };
        let mut first = self.page(args, None).await?;
        if editing {
            first.check_publish(self, None)?;
        }
        if hold && first.commit.is_some() {
            self.code = "UNAVAILABLE".into();
            timeout(Duration::from_secs(15), async {
                while first.mirror_state == "syncing" {
                    tokio::time::sleep(Duration::from_millis(400)).await;
                    first = self
                        .page(json!({"commit":first.commit}), Some(&first))
                        .await?;
                    self.code = "UNAVAILABLE".into();
                }
                ensure!(
                    first.mirror_state == "ready",
                    "mirror is {}",
                    first.mirror_state
                );
                Ok::<_, anyhow::Error>(())
            })
            .await
            .context("timed out waiting for the held mirror")??;
            self.code.clear();
        }
        while let Some(offset) = first.next_offset {
            let next = self
                .page(json!({"commit":first.commit,"offset":offset}), Some(&first))
                .await?;
            first.files.extend(next.files);
            first.next_offset = next.next_offset;
        }
        let mut seen = HashSet::new();
        ensure!(
            first
                .files
                .iter()
                .all(|f| crate::mirror::valid_path(&f.path)
                    && seen.insert(&f.path)
                    && f.size <= MAX_FILE),
            "invalid manifest"
        );
        Ok(first)
    }

    pub async fn file(&mut self, path: String, commit: Option<String>) -> Result<(Value, String)> {
        let mut args = json!({"path":path});
        if commit.is_some() {
            args["commit"] = json!(commit);
        }
        let mut page = self.request(args, None).await?;
        let entry: Entry = serde_json::from_value(page.clone())?;
        let selected = page["commit"]
            .as_str()
            .context("missing file revision")?
            .to_owned();
        ensure!(
            entry.path == path && entry.size <= MAX_FILE && commit.is_none_or(|c| c == selected),
            "wrong file"
        );
        let context = page["context_id"]
            .as_str()
            .context("missing terminal context")?
            .to_owned();
        let mut bytes = Vec::new();
        loop {
            ensure!(
                page["commit"] == selected
                    && page["context_id"] == context
                    && page["offset"] == bytes.len()
                    && serde_json::from_value::<Entry>(page.clone())? == entry,
                "inconsistent file page"
            );
            let chunk =
                STANDARD.decode(page["content_base64"].as_str().context("missing content")?)?;
            ensure!(
                chunk.len() <= 128 * 1024 && bytes.len() + chunk.len() <= entry.size,
                "invalid chunk"
            );
            bytes.extend_from_slice(&chunk);
            if page["next_offset"].is_null() {
                break;
            }
            ensure!(
                !chunk.is_empty() && page["next_offset"] == bytes.len(),
                "invalid continuation"
            );
            page = self
                .request(
                    json!({"commit":selected,"path":path,"offset":bytes.len()}),
                    None,
                )
                .await?;
        }
        entry.verify(&bytes)?;
        let text = String::from_utf8(bytes)?;
        let mut result = serde_json::to_value(entry)?;
        result["commit"] = json!(selected);
        result["content"] = json!(text);
        Ok((result, text))
    }

    pub async fn publish(&mut self, draft: &Draft, args: Value) -> Result<Value> {
        let result = self.request(args, Some(draft)).await?;
        ensure!(
            result.get("parent") == Some(&json!(draft.parent()))
                && result["commit"] != result["parent"]
                && result["change_count"].as_u64().is_some_and(|n| n > 0),
            "invalid publication confirmation"
        );
        Ok(result)
    }
}

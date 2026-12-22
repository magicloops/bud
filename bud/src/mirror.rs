//! One cancellable desired-state sync per authenticated connection. Nothing here executes a skill.
use crate::transport::{send_transport_frame, TransportSender};
use crate::util::{new_message_id, now_millis};
use anyhow::{ensure, Context, Result};
use reqwest::{Client, Url};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashSet},
    fs,
    os::unix::fs::{symlink, MetadataExt, PermissionsExt},
    path::{Path, PathBuf},
    time::Duration,
};
use tokio::{sync::Mutex, task::JoinHandle};

pub struct Mirror {
    base: PathBuf,
    worker: Mutex<Option<JoinHandle<()>>>,
}

#[derive(Deserialize)]
struct Desired {
    set_id: String,
    complete: bool,
    buds: Vec<Bud>,
}
#[derive(Deserialize)]
struct Bud {
    bud_id: String,
    current: Option<String>,
    keep: Vec<String>,
    commits: Vec<Tree>,
    #[serde(default)]
    unavailable: bool,
}
#[derive(Deserialize)]
struct Tree {
    commit: String,
    manifest_size: usize,
    manifest_sha256: String,
    manifest_url: String,
    files_url: String,
    ticket: String,
    ticket_expires_at: u64,
}
#[derive(Deserialize)]
struct Manifest {
    bud_id: String,
    commit: String,
    files: Vec<File>,
    skills: Vec<Skill>,
}
#[derive(Deserialize)]
struct File {
    path: String,
    sha256: String,
    size: usize,
    executable: bool,
}
#[derive(Deserialize)]
struct Skill {
    name: String,
    requires: Vec<String>,
}

fn hex(s: &str, len: usize) -> bool {
    s.len() == len
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}
fn id(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 128
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}
fn digest(data: &[u8]) -> String {
    format!("{:x}", Sha256::digest(data))
}
pub(crate) fn valid_path(s: &str) -> bool {
    (s == "BUD.md" || (s.starts_with("skills/") && s.split('/').count() >= 3))
        && s.encode_utf16().count() <= 200
        && !s.contains(['\\', '\0', '\r', '\n'])
        && s.split('/')
            .all(|p| !p.is_empty() && !p.starts_with('.') && p.trim() == p)
}

impl Mirror {
    pub fn new(base: PathBuf) -> Self {
        Self {
            base: crate::instance::canonical_path(&base).unwrap_or(base),
            worker: Mutex::new(None),
        }
    }
    pub fn capability(&self) -> Value {
        json!({"version":1,"base_dir":self.base})
    }
    pub async fn stop(&self) {
        if let Some(old) = self.worker.lock().await.take() {
            old.abort();
            let _ = old.await;
        }
    }
    pub async fn receive(&self, text: &str, sender: TransportSender) {
        let Ok(set) = serde_json::from_str::<Desired>(text) else {
            tracing::warn!("invalid mirror frame");
            return;
        };
        let mut ids = HashSet::new();
        if !set.complete
            || !id(&set.set_id)
            || !set
                .buds
                .iter()
                .all(|b| id(&b.bud_id) && ids.insert(b.bud_id.clone()))
        {
            return;
        }
        self.stop().await;
        let root = self.base.join("buds");
        let worker = tokio::spawn(async move {
            let Ok(client) = Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .timeout(Duration::from_secs(30))
                .build()
            else {
                return;
            };
            if reconcile(&root, &ids).is_err() {
                tracing::warn!("mirror cleanup failed");
                return;
            }
            for bud in set.buds {
                let result = apply(&client, &root.join(&bud.bud_id), &bud).await;
                let mut frame = json!({"type":"bud_mirror_status","proto":crate::protocol::PROTO_VERSION,"id":new_message_id(),"ts":now_millis(),"ext":{},
                    "set_id":set.set_id,"bud_id":bud.bud_id,"state":"failed","current":null,"held":[],"unmet":{}});
                match result {
                    Ok(unmet) => {
                        frame["state"] = json!("ready");
                        frame["current"] = json!(bud.current);
                        frame["held"] = json!(bud.keep);
                        frame["unmet"] = json!(unmet);
                    }
                    Err(e) => {
                        let code = match e.to_string().as_str() {
                            "ticket_expired" => "ticket_expired",
                            "invalid_manifest" => "invalid_manifest",
                            "download_failed" => "download_failed",
                            "digest_mismatch" => "digest_mismatch",
                            _ => "io_error",
                        };
                        frame["error"] = json!(code);
                        tracing::warn!(error=?e.downcast_ref::<std::io::Error>(),code, "mirror update failed");
                    }
                }
                if send_transport_frame(&sender, frame).is_err() {
                    break;
                }
            }
        });
        *self.worker.lock().await = Some(worker);
    }
}

fn chmod(p: &Path, mode: u32) -> Result<()> {
    fs::set_permissions(p, fs::Permissions::from_mode(mode))?;
    Ok(())
}
fn directory(p: &Path) -> Result<()> {
    if !p.try_exists()? {
        fs::create_dir(p)?
    }
    ensure!(p.symlink_metadata()?.is_dir(), "invalid directory");
    Ok(())
}
// Never follow links during cleanup, even for a partially constructed tree.
fn remove(p: &Path) -> Result<()> {
    match p.symlink_metadata() {
        Ok(m) if m.is_dir() => {
            chmod(p, 0o700)?;
            for entry in fs::read_dir(p)? {
                remove(&entry?.path())?
            }
            fs::remove_dir(p)?;
        }
        Ok(_) => fs::remove_file(p)?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
        Err(e) => return Err(e.into()),
    }
    Ok(())
}
fn reconcile(root: &Path, ids: &HashSet<String>) -> Result<()> {
    directory(root)?;
    chmod(root, 0o700)?;
    for entry in fs::read_dir(root)? {
        let entry = entry?;
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if id(&name)
            && !ids.contains(name.as_ref())
            && entry.file_type()?.is_dir()
            && entry.path().join(".mirror").is_file()
        {
            remove(&entry.path())?;
        }
    }
    Ok(())
}

async fn download(
    client: &Client,
    tree: &Tree,
    url: &str,
    size: usize,
    sha: &str,
) -> Result<Vec<u8>> {
    ensure!(tree.ticket_expires_at > now_millis(), "ticket_expired");
    let url = Url::parse(url).context("invalid_manifest")?;
    ensure!(
        url.scheme() == "https"
            || (url.scheme() == "http"
                && matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"))),
        "invalid_manifest"
    );
    let mut response = client
        .get(url)
        .bearer_auth(&tree.ticket)
        .send()
        .await
        .context("download_failed")?;
    ensure!(
        response.status() == 200 && response.content_length().is_none_or(|n| n <= size as u64),
        "download_failed"
    );
    let mut data = Vec::with_capacity(size);
    while let Some(chunk) = response.chunk().await.context("download_failed")? {
        ensure!(chunk.len() <= size - data.len(), "digest_mismatch");
        data.extend_from_slice(&chunk);
    }
    ensure!(
        data.len() == size && digest(&data) == sha,
        "digest_mismatch"
    );
    Ok(data)
}

async fn missing(skills: Vec<Skill>) -> Result<BTreeMap<String, Vec<String>>> {
    let mut unmet = BTreeMap::new();
    let mut names = Vec::new();
    for skill in &skills {
        ensure!(
            id(&skill.name) && skill.requires.len() <= 32,
            "invalid_manifest"
        );
        for cmd in &skill.requires {
            ensure!(
                !cmd.is_empty()
                    && cmd.len() <= 64
                    && !cmd.starts_with('-')
                    && cmd
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"_.+-".contains(&b)),
                "invalid_manifest"
            );
            names.push(cmd.as_str());
        }
    }
    if names.is_empty() {
        return Ok(unmet);
    }
    // No user-supplied values in shell source. Treat timeout and shell errors as missing.
    let mut process =
        tokio::process::Command::new(std::env::var_os("SHELL").unwrap_or_else(|| "/bin/sh".into()));
    process.kill_on_drop(true).args(["-lc",r#"for name do if command -v "$name" >/dev/null 2>&1; then printf 'bud-found:%s\n' "$name"; fi; done"#,"bud-check"]).args(&names);
    let output = tokio::time::timeout(Duration::from_secs(3), process.output())
        .await
        .ok()
        .and_then(Result::ok);
    let text = output
        .map(|o| String::from_utf8_lossy(&o.stdout).into_owned())
        .unwrap_or_default();
    let found: HashSet<_> = text
        .lines()
        .filter_map(|s| s.strip_prefix("bud-found:"))
        .collect();
    for skill in skills {
        let absent: Vec<_> = skill
            .requires
            .into_iter()
            .filter(|cmd| !found.contains(cmd.as_str()))
            .collect();
        if !absent.is_empty() {
            unmet.insert(skill.name, absent);
        }
    }
    Ok(unmet)
}

fn seal(p: &Path) -> Result<()> {
    for entry in fs::read_dir(p)? {
        let entry = entry?;
        if entry.file_type()?.is_dir() {
            seal(&entry.path())?
        }
    }
    chmod(p, 0o555)
}
fn verified(p: &Path, f: &File) -> bool {
    p.symlink_metadata().is_ok_and(|m| {
        m.is_file()
            && m.len() == f.size as u64
            && (m.mode() & 0o7777) == if f.executable { 0o555 } else { 0o444 }
    }) && fs::read(p).is_ok_and(|v| digest(&v) == f.sha256)
}

// Verify the entire tree. An extra import or an intermediate symlink could
// change what a script runs even when the script itself still hashes correctly.
fn matches_tree(root: &Path, files: &[File]) -> Result<bool> {
    fn collect(root: &Path, dir: &Path, paths: &mut HashSet<PathBuf>) -> Result<()> {
        ensure!(dir.symlink_metadata()?.is_dir(), "digest_mismatch");
        for entry in fs::read_dir(dir)? {
            let entry = entry?;
            let ty = entry.file_type()?;
            if ty.is_dir() {
                collect(root, &entry.path(), paths)?
            } else {
                ensure!(ty.is_file(), "digest_mismatch");
                paths.insert(entry.path().strip_prefix(root)?.to_owned());
            }
        }
        Ok(())
    }
    let mut paths = HashSet::new();
    collect(root, root, &mut paths)?;
    Ok(files.len() == paths.len()
        && files
            .iter()
            .all(|f| paths.remove(Path::new(&f.path)) && verified(&root.join(&f.path), f)))
}

async fn materialize(client: &Client, root: &Path, bud: &str, tree: &Tree) -> Result<Vec<Skill>> {
    ensure!(
        tree.manifest_size <= 1024 * 1024 && hex(&tree.manifest_sha256, 64),
        "invalid_manifest"
    );
    let data = download(
        client,
        tree,
        &tree.manifest_url,
        tree.manifest_size,
        &tree.manifest_sha256,
    )
    .await?;
    let m: Manifest = serde_json::from_slice(&data).context("invalid_manifest")?;
    ensure!(
        m.bud_id == bud && m.commit == tree.commit && m.files.len() <= 500 && m.skills.len() <= 50,
        "invalid_manifest"
    );
    let dest = root.join("commits").join(&tree.commit);
    if dest.try_exists()? {
        ensure!(matches_tree(&dest, &m.files)?, "digest_mismatch");
        seal(&dest)?;
        return Ok(m.skills);
    }
    let stage = root.join("staging").join(&tree.commit);
    directory(&stage)?;
    for f in &m.files {
        ensure!(
            valid_path(&f.path)
                && hex(&f.sha256, 64)
                && f.size <= 256 * 1024
                && !(f.path == "BUD.md" && f.executable),
            "invalid_manifest"
        );
        let obj = root.join("objects").join(format!(
            "{}{}",
            f.sha256,
            if f.executable { ".x" } else { "" }
        ));
        if !verified(&obj, f) {
            let data = download(
                client,
                tree,
                &format!("{}{}", tree.files_url, f.sha256),
                f.size,
                &f.sha256,
            )
            .await?;
            let mut tmp = tempfile::NamedTempFile::new_in(root.join("objects"))?;
            std::io::Write::write_all(&mut tmp, &data)?;
            chmod(tmp.path(), if f.executable { 0o555 } else { 0o444 })?;
            tmp.persist(&obj)?;
        }
        let file = stage.join(&f.path);
        fs::create_dir_all(file.parent().context("invalid_manifest")?)?;
        fs::hard_link(obj, file)?;
    }
    seal(&stage)?;
    // macOS requires owner write on the directory being renamed.
    chmod(&stage, 0o700)?;
    fs::rename(stage, &dest)?;
    chmod(&dest, 0o555)?;
    Ok(m.skills)
}

async fn apply(
    client: &Client,
    root: &Path,
    bud: &Bud,
) -> Result<BTreeMap<String, BTreeMap<String, Vec<String>>>> {
    ensure!(!bud.unavailable, "download_failed");
    ensure!(
        bud.keep.len() == bud.commits.len()
            && bud.current.as_ref().is_none_or(|c| bud.keep.contains(c))
            && bud
                .commits
                .iter()
                .zip(&bud.keep)
                .all(|(t, c)| t.commit == *c && hex(c, 40)),
        "invalid_manifest"
    );
    directory(root)?;
    let marker = root.join(".mirror");
    if !marker.try_exists()? {
        ensure!(fs::read_dir(root)?.next().is_none(), "directory occupied");
        fs::File::create_new(marker)?;
    }
    for name in ["objects", "commits"] {
        directory(&root.join(name))?;
    }
    remove(&root.join("staging"))?;
    directory(&root.join("staging"))?;
    let mut unmet = BTreeMap::new();
    for tree in &bud.commits {
        let skills = materialize(client, root, &bud.bud_id, tree).await?;
        unmet.insert(tree.commit.clone(), missing(skills).await?);
    }
    let current = root.join("current");
    if let Some(commit) = &bud.current {
        let temp = root.join("staging/current");
        symlink(Path::new("commits").join(commit), &temp)?;
        fs::rename(temp, current)?;
    } else {
        remove(&current)?
    }
    for entry in fs::read_dir(root.join("commits"))? {
        let entry = entry?;
        if !bud.keep.iter().any(|c| entry.file_name() == c.as_str()) {
            remove(&entry.path())?;
        }
    }
    for entry in fs::read_dir(root.join("objects"))? {
        let entry = entry?;
        if entry.path().symlink_metadata()?.nlink() == 1 {
            remove(&entry.path())?;
        }
    }
    Ok(unmet)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn cache_checks_content_and_never_follows_links_on_removal() {
        let base = tempfile::tempdir().unwrap();
        let root = base.path().join("buds");
        let tree = root.join("bud_a");
        let script = tree.join("skills/app/run");
        fs::create_dir_all(script.parent().unwrap()).unwrap();
        fs::write(&script, b"ok").unwrap();
        chmod(&script, 0o555).unwrap();
        let files = [File {
            path: "skills/app/run".to_owned(),
            size: 2,
            executable: true,
            sha256: digest(b"ok"),
        }];
        assert!(matches_tree(&tree, &files).unwrap());
        chmod(&script, 0o755).unwrap();
        fs::write(&script, b"no").unwrap();
        chmod(&script, 0o555).unwrap();
        assert!(!matches_tree(&tree, &files).unwrap());
        let other = base.path().join("other");
        fs::write(&other, b"keep").unwrap();
        symlink(&other, tree.join("unexpected")).unwrap();
        assert!(matches_tree(&tree, &files).is_err());
        fs::write(tree.join(".mirror"), b"").unwrap();
        seal(&tree).unwrap();
        reconcile(&root, &HashSet::new()).unwrap();
        assert!(!tree.exists());
        assert_eq!(fs::read(&other).unwrap(), b"keep");
    }

    #[tokio::test]
    async fn corrupt_download_keeps_previous_tree_until_verified_retry() -> Result<()> {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let base = tempfile::tempdir()?;
        let root = base.path().join("bud_a");
        let client = Client::builder().no_proxy().build()?;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let origin = format!("http://{}", listener.local_addr()?);
        let revision = |commit: String, body: &[u8]| {
            let manifest = serde_json::to_vec(&json!({
                "bud_id":"bud_a", "commit":commit, "skills":[],
                "files":[{"path":"BUD.md","size":body.len(),"sha256":digest(body),"executable":false}]
            })).unwrap();
            let tree = Tree {
                commit: commit.clone(),
                manifest_size: manifest.len(),
                manifest_sha256: digest(&manifest),
                manifest_url: format!("{origin}/manifest"),
                files_url: format!("{origin}/files/"),
                ticket: "test".into(),
                ticket_expires_at: now_millis() + 60_000,
            };
            let bud = Bud {
                bud_id: "bud_a".into(),
                current: Some(commit.clone()),
                keep: vec![commit],
                commits: vec![tree],
                unavailable: false,
            };
            (bud, manifest)
        };
        let (a, first) = revision("a".repeat(40), b"A");
        let (b, next) = revision("b".repeat(40), b"B");
        let server = tokio::spawn(async move {
            for body in [
                first,
                b"A".to_vec(),
                next.clone(),
                b"?".to_vec(),
                next,
                b"B".to_vec(),
            ] {
                let (mut socket, _) = listener.accept().await?;
                let mut request = [0; 2048];
                socket.readable().await?;
                let n = socket.read(&mut request).await?;
                assert!(n > 0);
                let headers = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                socket.write_all(headers.as_bytes()).await?;
                socket.write_all(&body).await?;
            }
            Ok::<(), std::io::Error>(())
        });

        let path = root.join("current/BUD.md");
        apply(&client, &root, &a).await?;
        assert_eq!(fs::read(&path)?, b"A");
        assert_eq!(fs::metadata(&path)?.mode() & 0o777, 0o444);
        assert_eq!(
            apply(&client, &root, &b).await.unwrap_err().to_string(),
            "digest_mismatch"
        );
        assert_eq!(fs::read(&path)?, b"A");
        assert!(!root.join("commits").join(&b.keep[0]).exists());
        apply(&client, &root, &b).await?;
        assert_eq!(fs::read(&path)?, b"B");
        assert!(!root.join("commits").join(&a.keep[0]).exists());
        server.await??;
        remove(&root)
    }

    #[test]
    fn manifest_paths_are_relative_and_confined() {
        assert!(valid_path("skills/tool/scripts/run.py"));
        for bad in [
            "/skills/a/b",
            "skills/a/../file",
            "skills/a/.env",
            "skills/a/",
            "skills//app",
            "unrelated",
        ] {
            assert!(!valid_path(bad));
        }
    }

    #[tokio::test]
    async fn missing_commands_are_data() {
        let check = |name: &str| Skill {
            name: "app".into(),
            requires: vec![name.into()],
        };
        assert!(missing(vec![check("sh")]).await.unwrap().is_empty());
        assert!(missing(vec![check("this-command-is-missing-for-bud")])
            .await
            .unwrap()
            .contains_key("app"));
        assert!(missing(vec![check("sh;echo")]).await.is_err());
    }
}

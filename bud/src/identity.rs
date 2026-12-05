use std::path::{Path, PathBuf};

use anyhow::{bail, Result};
use serde::{Deserialize, Serialize};
use tokio::fs;
use tokio::io::AsyncWriteExt;
use ulid::Ulid;

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct DeviceIdentity {
    /// The id the service knows this install by. Identity files written before
    /// the service separated Buds from machines call it `bud_id`; they are
    /// read as-is and rewritten with the new name on the next save.
    #[serde(alias = "bud_id")]
    pub machine_id: String,
    pub device_secret: String,
    pub server_url: String,
    pub name: String,
    pub default_cwd: String,
}

pub async fn load_identity(path: &Path) -> Result<Option<DeviceIdentity>> {
    match fs::read(path).await {
        Ok(bytes) => {
            let identity = match serde_json::from_slice::<DeviceIdentity>(&bytes) {
                Ok(identity) => identity,
                Err(_) => return Ok(None),
            };

            if identity.machine_id.trim().is_empty() || identity.device_secret.trim().is_empty() {
                return Ok(None);
            }

            // A file from before the rename is rewritten once, so the old key
            // does not outlive the first start of an upgraded daemon. Failing
            // to rewrite is not fatal: the identity itself was read.
            let legacy_key = serde_json::from_slice::<serde_json::Value>(&bytes)
                .ok()
                .is_some_and(|value| value.get("bud_id").is_some());
            if legacy_key {
                let _ = persist_identity(path, &identity).await;
            }

            Ok(Some(identity))
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(err.into()),
    }
}

pub async fn persist_identity(path: &Path, identity: &DeviceIdentity) -> Result<()> {
    let serialized = serde_json::to_vec_pretty(identity)?;
    write_private_file(path, &serialized).await
}

pub async fn clear_identity(path: &Path) -> Result<()> {
    match fs::remove_file(path).await {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(err.into()),
    }
}

pub async fn load_or_create_installation_id(path: &Path) -> Result<String> {
    match fs::read_to_string(path).await {
        Ok(value) => {
            let installation_id = value.trim().to_string();
            if installation_id.is_empty() {
                bail!("installation id file is empty");
            }
            Ok(installation_id)
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            let installation_id = format!("inst_{}", Ulid::new());
            write_private_file(path, installation_id.as_bytes()).await?;
            Ok(installation_id)
        }
        Err(err) => Err(err.into()),
    }
}

pub fn installation_id_path(identity_path: &Path) -> PathBuf {
    match identity_path.parent() {
        Some(parent) => parent.join("installation-id"),
        None => PathBuf::from("installation-id"),
    }
}

async fn write_private_file(path: &Path, bytes: &[u8]) -> Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).await?;
    }

    let mut file = fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .open(path)
        .await?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;

        let perms = std::fs::Permissions::from_mode(0o600);
        let owned_path = path.to_path_buf();
        tokio::task::spawn_blocking(move || std::fs::set_permissions(owned_path, perms)).await??;
    }

    file.write_all(bytes).await?;
    file.sync_all().await?;
    Ok(())
}

/// Refuse cross-environment reuse before auth failures can clear credentials.
pub async fn validate_server(path: &Path, server: &str) -> Result<()> {
    if let Some(identity) = load_identity(path).await? {
        if !same_service(&identity.server_url, server)? {
            bail!("stored Bud identity belongs to a different service origin; select a separate --base-dir and claim it (existing identity preserved)");
        }
    }
    Ok(())
}

/// Same origin, with `ws`/`wss` read as `http`/`https`. For local development
/// only, the same loopback host and port also count as one service with or
/// without TLS: the local service serves both from one port (`pnpm dev` and
/// `pnpm dev:https`). A deployed service is never on loopback, so this does not
/// relax the check anywhere else.
fn same_service(stored: &str, configured: &str) -> Result<bool> {
    let (stored, configured) = (http_url(stored)?, http_url(configured)?);
    if stored.origin() == configured.origin() {
        return Ok(true);
    }
    let loopback = |url: &url::Url| match url.host() {
        Some(url::Host::Domain(domain)) => domain.eq_ignore_ascii_case("localhost"),
        Some(url::Host::Ipv4(address)) => address.is_loopback(),
        Some(url::Host::Ipv6(address)) => address.is_loopback(),
        None => false,
    };
    Ok(loopback(&stored)
        && stored.host() == configured.host()
        && stored.port().is_some()
        && stored.port() == configured.port())
}

fn http_url(value: &str) -> Result<url::Url> {
    let mut url = url::Url::parse(value)?;
    let scheme = match url.scheme() {
        "ws" => "http",
        "wss" => "https",
        other => other,
    }
    .to_owned();
    url.set_scheme(&scheme)
        .map_err(|_| anyhow::anyhow!("invalid service scheme"))?;
    Ok(url)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn origin_mismatch_preserves_identity_and_accepts_http_ws_equivalence() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("identity.json");
        let identity = DeviceIdentity {
            machine_id: "bud-test".into(),
            device_secret: "secret".into(),
            server_url: "wss://app.bud.dev/ws".into(),
            name: "test".into(),
            default_cwd: "/tmp".into(),
        };
        persist_identity(&path, &identity).await.unwrap();
        let before = fs::read(&path).await.unwrap();
        validate_server(&path, "https://app.bud.dev/")
            .await
            .unwrap();
        assert!(validate_server(&path, "wss://localhost:3443/ws")
            .await
            .is_err());
        assert_eq!(fs::read(&path).await.unwrap(), before);
    }

    #[test]
    fn local_service_is_the_same_with_or_without_tls_on_one_port() {
        // `pnpm dev` and `pnpm dev:https` both serve the daemon on :3000.
        assert!(same_service("ws://localhost:3000/ws", "wss://localhost:3000/ws").unwrap());
        assert!(same_service("wss://127.0.0.1:3000/ws", "ws://127.0.0.1:3000/ws").unwrap());
        assert!(same_service("ws://[::1]:3000/ws", "wss://[::1]:3000/ws").unwrap());
        // A different local port is another service (Caddy on :3443), and the
        // host must match as written.
        assert!(!same_service("ws://localhost:3000/ws", "wss://localhost:3443/ws").unwrap());
        assert!(!same_service("ws://localhost:3000/ws", "wss://127.0.0.1:3000/ws").unwrap());
        // Never relaxed off loopback, nor on default ports.
        assert!(!same_service("ws://app.bud.dev/ws", "wss://app.bud.dev/ws").unwrap());
        assert!(!same_service("ws://bud.lan:3000/ws", "wss://bud.lan:3000/ws").unwrap());
        assert!(!same_service("ws://localhost/ws", "wss://localhost/ws").unwrap());
    }

    #[tokio::test]
    async fn identity_file_with_the_old_key_is_read_and_rewritten() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("identity.json");
        fs::write(
            &path,
            r#"{"bud_id":"b_01OLD","device_secret":"secret","server_url":"wss://app.bud.dev/ws","name":"host","default_cwd":"/tmp"}"#,
        )
        .await
        .unwrap();

        let identity = load_identity(&path).await.unwrap().expect("identity");
        assert_eq!(identity.machine_id, "b_01OLD");
        assert_eq!(identity.device_secret, "secret");

        let rewritten: serde_json::Value =
            serde_json::from_slice(&fs::read(&path).await.unwrap()).unwrap();
        assert_eq!(rewritten["machine_id"], "b_01OLD");
        assert!(rewritten.get("bud_id").is_none());
        // And it still loads, now through the new key.
        assert_eq!(
            load_identity(&path).await.unwrap().unwrap().machine_id,
            "b_01OLD"
        );
    }
}

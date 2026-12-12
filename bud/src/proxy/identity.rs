//! Explicit, exact-host enrollment. The only trust anchor is the owner's
//! dedicated, self-signed end-entity certificate. Never install a shared CA.
use super::ProxyManager;
use crate::protocol::AppBinding;
use anyhow::{ensure, Result};
use app_tls::TlsConnector;
use rustls::{
    pki_types::{CertificateDer, ServerName},
    ClientConfig, RootCertStore,
};
use sha2::{Digest, Sha256};
use std::{
    net::SocketAddr,
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::{
    io::{AsyncRead, AsyncWrite},
    net::TcpStream,
};

pub(super) trait Socket: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> Socket for T {}

#[derive(Clone)]
pub(super) struct Proof {
    pub host: String,
    pub address: SocketAddr,
    pub watch_id: String,
    pub app_id: Option<String>,
    pub generation: Option<u32>,
    pub registration: String,
    pub at: Instant,
}

// Latch a certificate mismatch between polls, even if the old leaf
// comes back before the next snapshot.
#[derive(Debug, Default)]
pub(super) struct Rejected {
    ids: std::sync::Mutex<std::collections::HashSet<(String, u32)>>,
    pub changed: tokio::sync::Notify,
}
impl Rejected {
    pub fn contains(&self, app: &str, generation: u32) -> bool {
        self.ids
            .lock()
            .unwrap()
            .contains(&(app.to_owned(), generation))
    }
    pub fn retain(&self, keep: impl FnMut(&(String, u32)) -> bool) {
        self.ids.lock().unwrap().retain(keep);
    }
}

// Enforce an exact leaf match in addition to standard time, SAN, usage
// and handshake signature verification, even if a CA file was supplied.
#[derive(Debug)]
struct Pinned {
    leaf: CertificateDer<'static>,
    bound: Option<(Arc<Rejected>, String, u32)>,
    verifier: Arc<rustls::client::WebPkiServerVerifier>,
}

use rustls::{
    client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier},
    pki_types::UnixTime,
    DigitallySignedStruct, Error, SignatureScheme,
};
impl ServerCertVerifier for Pinned {
    fn verify_server_cert(
        &self,
        leaf: &CertificateDer<'_>,
        chain: &[CertificateDer<'_>],
        name: &ServerName<'_>,
        ocsp: &[u8],
        now: UnixTime,
    ) -> Result<ServerCertVerified, Error> {
        if leaf.as_ref() != self.leaf.as_ref() {
            if let Some((rejected, app, generation)) = &self.bound {
                if rejected
                    .ids
                    .lock()
                    .unwrap()
                    .insert((app.clone(), *generation))
                {
                    rejected.changed.notify_one();
                }
            }
            return Err(Error::General("app certificate mismatch".into()));
        }
        self.verifier
            .verify_server_cert(leaf, chain, name, ocsp, now)
    }
    fn verify_tls12_signature(
        &self,
        msg: &[u8],
        cert: &CertificateDer<'_>,
        signature: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, Error> {
        self.verifier.verify_tls12_signature(msg, cert, signature)
    }
    fn verify_tls13_signature(
        &self,
        msg: &[u8],
        cert: &CertificateDer<'_>,
        signature: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, Error> {
        self.verifier.verify_tls13_signature(msg, cert, signature)
    }
    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.verifier.supported_verify_schemes()
    }
}

pub(super) struct Registered {
    pub registration: String,
    tls: ClientConfig,
}

impl Registered {
    pub fn client(&self, host: &str, address: SocketAddr) -> Result<reqwest::Client> {
        Ok(reqwest::Client::builder()
            .https_only(true)
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .pool_max_idle_per_host(0)
            .resolve(host, address)
            .use_preconfigured_tls(self.tls.clone())
            .build()?)
    }
    pub async fn connect(&self, host: &str, address: SocketAddr) -> Result<Box<dyn Socket>> {
        ensure!(address.ip().is_loopback(), "not loopback");
        let tcp = TcpStream::connect(address).await?;
        let stream = TlsConnector::from(Arc::new(self.tls.clone()))
            .connect(ServerName::try_from(host.to_owned())?, tcp)
            .await?;
        Ok(Box::new(stream))
    }
}

impl ProxyManager {
    pub fn with_registrations(path: std::path::PathBuf) -> Self {
        Self {
            registrations: Some(path),
            ..Self::default()
        }
    }

    pub(super) async fn registered(
        &self,
        host: &str,
        port: u16,
        binding: Option<(&str, u32)>,
    ) -> Result<Option<Registered>> {
        let Some(root) = &self.registrations else {
            return Ok(None);
        };
        ensure!(
            matches!(host, "localhost" | "::1" | "127.0.0.1"),
            "invalid host"
        );
        let path = root.join(format!("{host}-{port}.der"));
        let meta = match tokio::fs::symlink_metadata(&path).await {
            Ok(m) => m,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e.into()),
        };
        ensure!(
            meta.is_file() && meta.len() <= 16384,
            "invalid registration"
        );
        let der = tokio::fs::read(path).await?;
        let registration = format!("{:x}", Sha256::digest(&der));
        let mut roots = RootCertStore::empty();
        let leaf = CertificateDer::from(der);
        roots.add(leaf.clone())?;
        let verifier = rustls::client::WebPkiServerVerifier::builder_with_provider(
            Arc::new(roots),
            Arc::new(rustls::crypto::ring::default_provider()),
        )
        .build()?;
        let mut tls =
            ClientConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider()))
                .with_safe_default_protocol_versions()?
                .dangerous()
                .with_custom_certificate_verifier(Arc::new(Pinned {
                    leaf,
                    verifier,
                    bound: binding.map(|(app, generation)| {
                        (self.rejected.clone(), app.to_owned(), generation)
                    }),
                }))
                .with_no_client_auth();
        tls.resumption = rustls::client::Resumption::disabled();
        Ok(Some(Registered { registration, tls }))
    }

    pub(super) fn current_proof(
        &self,
        host: &str,
        port: u16,
        b: &AppBinding,
    ) -> Option<SocketAddr> {
        if self.rejected.contains(&b.app_id, b.generation) {
            return None;
        }
        self.proofs
            .borrow()
            .iter()
            .find(|p| {
                p.host == host
                    && p.address.port() == port
                    && p.watch_id == b.watch_id
                    && p.app_id.as_ref() == Some(&b.app_id)
                    && p.generation == Some(b.generation)
                    && p.registration == b.registration
                    && p.at.elapsed() < Duration::from_secs(15)
            })
            .map(|p| p.address)
    }

    pub(super) async fn authorize(
        &self,
        host: &str,
        port: u16,
        binding: Option<&AppBinding>,
    ) -> Result<Option<(Registered, SocketAddr)>> {
        let identity = binding.map(|b| (b.app_id.as_str(), b.generation));
        match (self.registered(host, port, identity).await?, binding) {
            (None, None) => Ok(None),
            (Some(app), Some(b)) if b.generation > 0 && b.registration == app.registration => {
                let address = self
                    .current_proof(host, port, b)
                    .ok_or_else(|| anyhow::anyhow!("stale proof"))?;
                Ok(Some((app, address)))
            }
            _ => anyhow::bail!("app binding unavailable"),
        }
    }

    pub(super) async fn invalidated(&self, host: &str, port: u16, binding: Option<&AppBinding>) {
        let Some(b) = binding else {
            return std::future::pending().await;
        };
        let mut rx = self.proofs.subscribe();
        while self.current_proof(host, port, b).is_some() {
            if matches!(
                tokio::time::timeout(Duration::from_secs(5), rx.changed()).await,
                Ok(Err(_))
            ) {
                break;
            }
        }
    }
}

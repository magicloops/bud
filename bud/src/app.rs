use std::path::PathBuf;
use std::time::Duration;

use anyhow::{anyhow, bail, Context, Result};
use futures::{SinkExt, StreamExt};
use reqwest::Client;
use serde_json::{json, Map, Number, Value};
use tokio::net::TcpStream;
use tokio::sync::mpsc;
use tokio::task;
use tokio::time;
use tokio_stream::wrappers::ReceiverStream;
use tokio_tungstenite::{
    connect_async, tungstenite::protocol::Message, MaybeTlsStream, WebSocketStream,
};
use tracing::{info, warn};
use url::Url;

use crate::claim::{
    poll_device_auth_flow, print_device_claim_instructions, start_device_auth_flow,
};
use crate::config::BudArgs;
use crate::files::FileManager;
use crate::grpc_control::{
    bud::v1::BudEnvelope, connect_control_stream, envelope_to_json_text, json_frame_to_envelope,
    GrpcControlStream,
};
use crate::grpc_data::{connect_data_stream, json_frame_to_data_envelope};
use crate::identity::{
    clear_identity, installation_id_path, load_identity, load_or_create_installation_id,
    persist_identity, DeviceIdentity,
};
use crate::local_llm::{LocalLlmManager, LOCAL_LLM_HTTP_STREAM_TYPE};
use crate::proto_wire::{decode_bud_frame, encode_bud_frame};
use crate::protocol::{
    validate_inbound_envelope_proto, Envelope, ErrorFrame, FileOpenFrame, FileResolveFrame,
    HelloAckFrame, HelloChallengeFrame, LocalLlmOpenFrame, ProxyOpenFrame,
    ProxyWebSocketCloseFrame, ProxyWebSocketErrorFrame, ProxyWebSocketMessageFrame,
    ProxyWebSocketOpenFrame, RunFrame, StreamCloseFrame, StreamCreditFrame, StreamDataFrame,
    StreamResetFrame, TerminalCloseFrame, TerminalEnsureFrame, TerminalGridWatchFrame,
    TerminalInputFrame, TerminalObserveFrame, TerminalResizeFrame, TerminalSendFrame,
    DEFAULT_HEARTBEAT_SEC, PROTO_VERSION, TERMINAL_PROTO_VERSION,
};
use crate::proxy::ProxyManager;
use crate::run::RunExecutor;
use crate::terminal::{TerminalConfig, TerminalManager};
use crate::transport::{send_transport_frame, send_transport_message, TransportSender};
use crate::util::{compute_hmac, default_shell, new_message_id, now_millis};

pub struct BudApp {
    mirror: crate::mirror::Mirror,
    args: BudArgs,
    /// Resolved display name (explicit BUD_DEVICE_NAME or the machine's
    /// short hostname) — sent as `hello.name` / claim metadata; the service
    /// may stabilize it with a `-N` suffix on the owning account.
    device_name: String,
    identity_path: PathBuf,
    installation_id_path: PathBuf,
    installation_id: String,
    default_cwd: String,
    identity: Option<DeviceIdentity>,
    run_executor: RunExecutor,
    terminal_manager: TerminalManager,
    http_client: Client,
    proxy_http_client: Client,
    proxy_manager: ProxyManager,
    file_manager: FileManager,
    local_llm_manager: LocalLlmManager,
    browser_manager: crate::browser::BrowserManager,
    debug_enabled: bool,
    connection_budgets: ConnectionBudgets,
}

/// Startup budgets only; established sessions have no lifetime deadline.
#[derive(Clone, Copy)]
struct ConnectionBudgets {
    setup: Duration,
    authentication: Duration,
    data_attachment: Duration,
}

impl Default for ConnectionBudgets {
    fn default() -> Self {
        Self {
            setup: Duration::from_secs(30),
            authentication: Duration::from_secs(20),
            data_attachment: Duration::from_secs(10),
        }
    }
}

/// Dropping a pending setup future must not detach its channel writer.
struct SetupWriter(Option<task::JoinHandle<()>>);

impl SetupWriter {
    fn take(&mut self) -> task::JoinHandle<()> {
        self.0.take().expect("setup writer already transferred")
    }

    async fn shutdown(mut self) {
        let handle = self.take();
        handle.abort();
        let _ = handle.await;
    }
}

impl Drop for SetupWriter {
    fn drop(&mut self) {
        if let Some(handle) = &self.0 {
            handle.abort();
        }
    }
}

async fn connection_stage<T, E: From<anyhow::Error>>(
    transport: &'static str,
    stage: &'static str,
    budget: Duration,
    future: impl std::future::Future<Output = std::result::Result<T, E>>,
) -> std::result::Result<T, E> {
    let started = time::Instant::now();
    let budget_ms = budget.as_millis() as u64;
    info!(
        transport,
        stage, budget_ms, "Daemon connection stage started"
    );
    match time::timeout(budget, future).await {
        Ok(result) => {
            info!(
                transport,
                stage,
                elapsed_ms = started.elapsed().as_millis() as u64,
                ok = result.is_ok(),
                "Daemon connection stage completed"
            );
            result
        }
        Err(_) => {
            // The caller applies the existing retry or optional-carrier fallback.
            warn!(
                transport,
                stage,
                budget_ms,
                elapsed_ms = started.elapsed().as_millis() as u64,
                disposition = "retry_or_fallback",
                "Daemon connection stage timed out"
            );
            Err(anyhow!("{transport} {stage} timed out after {budget_ms} ms").into())
        }
    }
}

struct SessionMeta {
    machine_id: String,
    session_id: String,
    heartbeat_sec: u64,
    envelope_binary: bool,
}

#[derive(Clone, Copy)]
enum HelloTransportMode {
    WebSocket,
    GrpcControl,
}

struct GrpcDataAttachment {
    sender: mpsc::Sender<Value>,
    writer_handle: task::JoinHandle<()>,
    reader_handle: task::JoinHandle<()>,
}

impl GrpcDataAttachment {
    async fn shutdown(self) {
        drop(self.sender);
        self.writer_handle.abort();
        let _ = self.writer_handle.await;
        self.reader_handle.abort();
        let _ = self.reader_handle.await;
    }
}

enum HandshakeError {
    AuthFailed { code: String, message: String },
    Other(anyhow::Error),
}

impl From<anyhow::Error> for HandshakeError {
    fn from(error: anyhow::Error) -> Self {
        Self::Other(error)
    }
}

impl BudApp {
    pub async fn new(args: BudArgs) -> Self {
        let resolved_paths = args.resolved_paths();
        let identity_path = resolved_paths.identity_file.clone();
        let installation_id_path = installation_id_path(&identity_path);
        let default_cwd = resolved_paths.default_cwd.clone();
        let default_cwd_text = default_cwd.to_string_lossy().into_owned();
        let default_shell = default_shell().to_string();
        let debug_enabled = args.debug;
        let proxy_http_client = Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap_or_else(|_| Client::new());
        let local_llm_http_client = proxy_http_client.clone();
        let local_llm_manager = LocalLlmManager::new(&args, local_llm_http_client);
        let launcher_program = std::env::current_exe().unwrap_or_else(|_| PathBuf::from("bud"));
        let terminal_config = TerminalConfig {
            enabled: args.terminal_enabled,
            term_base_dir: resolved_paths.terminal_base_dir.join("term"),
            default_cwd: default_cwd_text.clone(),
            cols: args.terminal_cols,
            rows: args.terminal_rows,
            shell: default_shell.clone(),
            launcher_program,
            debug_enabled,
        };
        let device_name = args.device_name();
        // The file viewer may read anything its owner could, except the
        // daemon's own state: the device secret and other threads' terminal output.
        let file_denied_roots = vec![
            resolved_paths.base_dir.clone(),
            resolved_paths.terminal_base_dir.clone(),
            identity_path.clone(),
            installation_id_path.clone(),
        ];
        let mirror = crate::mirror::Mirror::new(resolved_paths.base_dir.clone());
        let browser_manager = crate::browser::BrowserManager::configured_for(
            resolved_paths.base_dir,
            args.server.clone(),
        )
        .await;
        Self {
            mirror,
            args,
            device_name,
            identity_path,
            installation_id_path,
            installation_id: String::new(),
            default_cwd: default_cwd_text,
            identity: None,
            run_executor: RunExecutor::new(default_cwd.clone()),
            terminal_manager: TerminalManager::new(terminal_config),
            http_client: Client::new(),
            proxy_http_client,
            proxy_manager: ProxyManager::default(),
            file_manager: FileManager::new(default_cwd, file_denied_roots),
            local_llm_manager,
            browser_manager,
            debug_enabled,
            connection_budgets: ConnectionBudgets::default(),
        }
    }

    pub async fn run(mut self) -> Result<()> {
        let _cli = if self.args.terminal_enabled {
            match crate::cli::Listener::start(self.terminal_manager.clone()).await {
                Ok(listener) => Some(listener),
                Err(error) => {
                    warn!(%error, "Terminal CLI unavailable");
                    None
                }
            }
        } else {
            None
        };
        let result = tokio::select! {
            result = self.run_loop() => result,
            result = shutdown_signal() => result,
        };
        // Use the current manager: identity re-claim can replace the original
        // manager while the run loop is alive. Keep self through cleanup.
        self.browser_manager.shutdown().await?;
        result
    }

    async fn run_loop(&mut self) -> Result<()> {
        self.installation_id = load_or_create_installation_id(&self.installation_id_path).await?;
        self.identity = load_identity(&self.identity_path).await?;
        if let Some(identity) = &self.identity {
            info!(machine_id = %identity.machine_id, "Loaded existing identity");
        } else {
            info!(
                installation_id = %self.installation_id,
                "No device credential found; device claim will be required"
            );
        }

        loop {
            match self.connect_once().await {
                Ok(_) => info!("Session ended; reconnecting"),
                Err(err) => warn!(error = ?err, "Session failed; retrying"),
            }
            time::sleep(Duration::from_secs(self.args.reconnect_base_sec)).await;
        }
    }

    async fn connect_once(&mut self) -> Result<()> {
        if let Some(endpoint) = self.args.grpc_control_url.clone() {
            match self.connect_once_grpc(endpoint).await {
                Ok(()) => return Ok(()),
                Err(err) if grpc_error_allows_websocket_fallback(&err) => {
                    warn!(
                        error = ?err,
                        server = %self.args.server,
                        "gRPC control unavailable; falling back to WebSocket baseline"
                    );
                }
                Err(err) => return Err(err),
            }
        }

        self.connect_once_websocket().await
    }

    async fn connect_once_websocket(&mut self) -> Result<()> {
        loop {
            if self.identity.is_none() && self.args.token.is_none() {
                self.local_llm_manager.refresh_capability().await;
                self.bootstrap_device_auth().await?;
            }

            self.local_llm_manager.refresh_capability().await;
            let url = Url::parse(&self.args.server)?;
            info!(server = %url, "Connecting to backend");
            let (stream, _) = connection_stage(
                "websocket",
                "transport_setup",
                self.connection_budgets.setup,
                async {
                    connect_async(url)
                        .await
                        .context("WebSocket transport setup failed")
                },
            )
            .await?;

            match self.perform_handshake(stream).await {
                Ok((stream, meta)) => {
                    info!(
                        machine_id = %meta.machine_id,
                        session_id = %meta.session_id,
                        heartbeat_sec = meta.heartbeat_sec,
                        "Handshake established"
                    );
                    return self.run_session(stream, meta).await;
                }
                Err(HandshakeError::AuthFailed { code, message }) => {
                    if self.args.token.is_some() {
                        bail!(
                            "backend error during handshake (code={}): {}",
                            code,
                            message
                        );
                    }

                    warn!(
                        code = %code,
                        message = %message,
                        "Stored device credential rejected; starting device claim flow"
                    );
                    self.clear_identity().await?;
                    self.bootstrap_device_auth().await?;
                }
                Err(HandshakeError::Other(err)) => return Err(err),
            }
        }
    }

    async fn connect_once_grpc(&mut self, endpoint: String) -> Result<()> {
        loop {
            if self.identity.is_none() && self.args.token.is_none() {
                self.local_llm_manager.refresh_capability().await;
                self.bootstrap_device_auth().await?;
            }

            self.local_llm_manager.refresh_capability().await;
            info!(endpoint = %endpoint, "Connecting to backend gRPC control gateway");
            let (frame_tx, mut frame_rx) = mpsc::unbounded_channel::<Value>();
            let (envelope_tx, envelope_rx) = mpsc::channel::<BudEnvelope>(128);
            let mut writer = SetupWriter(Some(task::spawn_local(async move {
                while let Some(frame) = frame_rx.recv().await {
                    let envelope = match json_frame_to_envelope(&frame) {
                        Ok(envelope) => envelope,
                        Err(err) => {
                            warn!(error = %err, "Failed to encode gRPC BudEnvelope");
                            break;
                        }
                    };
                    if envelope_tx.send(envelope).await.is_err() {
                        break;
                    }
                }
            })));
            let sender = TransportSender::grpc(frame_tx.clone());
            let hello_frame = self.build_hello_frame(HelloTransportMode::GrpcControl)?;
            send_transport_frame(&sender, hello_frame)?;

            let mut stream = match connection_stage(
                "grpc_control",
                "transport_setup",
                self.connection_budgets.setup,
                connect_control_stream(&endpoint, ReceiverStream::new(envelope_rx)),
            )
            .await
            {
                Ok(stream) => stream,
                Err(err) => {
                    drop(sender);
                    writer.shutdown().await;
                    return Err(err);
                }
            };

            match self.perform_grpc_handshake(&sender, &mut stream).await {
                Ok(meta) => {
                    info!(
                        machine_id = %meta.machine_id,
                        session_id = %meta.session_id,
                        heartbeat_sec = meta.heartbeat_sec,
                        "gRPC handshake established"
                    );
                    let data_attachment = match self.start_grpc_data_attachment(&meta).await {
                        Ok(attachment) => attachment,
                        Err(err) => {
                            warn!(
                                error = ?err,
                                "Failed to attach gRPC data stream; falling back to control stream for terminal output"
                            );
                            None
                        }
                    };
                    let session_sender = data_attachment
                        .as_ref()
                        .map(|attachment| {
                            TransportSender::grpc_with_data(
                                frame_tx.clone(),
                                attachment.sender.clone(),
                            )
                        })
                        .unwrap_or_else(|| sender.clone());
                    drop(sender);
                    return self
                        .run_grpc_session(
                            session_sender,
                            stream,
                            meta,
                            writer.take(),
                            data_attachment,
                        )
                        .await;
                }
                Err(HandshakeError::AuthFailed { code, message }) => {
                    drop(sender);
                    writer.shutdown().await;
                    if self.args.token.is_some() {
                        bail!(
                            "backend error during gRPC handshake (code={}): {}",
                            code,
                            message
                        );
                    }

                    warn!(
                        code = %code,
                        message = %message,
                        "Stored device credential rejected over gRPC; starting device claim flow"
                    );
                    self.clear_identity().await?;
                    self.bootstrap_device_auth().await?;
                }
                Err(HandshakeError::Other(err)) => {
                    drop(sender);
                    writer.shutdown().await;
                    return Err(err);
                }
            }
        }
    }

    async fn perform_grpc_handshake<S>(
        &mut self,
        sender: &TransportSender,
        stream: &mut S,
    ) -> std::result::Result<SessionMeta, HandshakeError>
    where
        S: futures::Stream<Item = std::result::Result<BudEnvelope, tonic::Status>> + Unpin,
    {
        let ack = connection_stage(
            "grpc_control",
            "authentication",
            self.connection_budgets.authentication,
            self.exchange_grpc_hello(sender, stream),
        )
        .await?;
        self.accept_hello_ack(ack, true).await
    }

    async fn exchange_grpc_hello<S>(
        &mut self,
        sender: &TransportSender,
        stream: &mut S,
    ) -> std::result::Result<HelloAckFrame, HandshakeError>
    where
        S: futures::Stream<Item = std::result::Result<BudEnvelope, tonic::Status>> + Unpin,
    {
        loop {
            let envelope = stream
                .next()
                .await
                .ok_or_else(|| {
                    HandshakeError::Other(anyhow!(
                        "gRPC control stream closed before handshake completed"
                    ))
                })?
                .map_err(|err| HandshakeError::Other(err.into()))?;
            let text = envelope_to_json_text(&envelope).map_err(HandshakeError::Other)?;
            let envelope: Envelope =
                serde_json::from_str(&text).map_err(|err| HandshakeError::Other(err.into()))?;
            validate_inbound_envelope_proto(&envelope).map_err(HandshakeError::Other)?;
            match envelope.kind.as_str() {
                "hello_ack" => {
                    let ack: HelloAckFrame = serde_json::from_str(&text)
                        .map_err(|err| HandshakeError::Other(err.into()))?;
                    return Ok(ack);
                }
                "hello_challenge" => {
                    let challenge: HelloChallengeFrame = serde_json::from_str(&text)
                        .map_err(|err| HandshakeError::Other(err.into()))?;
                    let identity = self.identity.as_ref().ok_or_else(|| {
                        HandshakeError::Other(anyhow!("no identity available for challenge"))
                    })?;
                    let proof = compute_hmac(&identity.device_secret, &challenge.nonce)
                        .map_err(HandshakeError::Other)?;
                    let proof_frame = json!({
                        "proto": PROTO_VERSION,
                        "type": "hello_proof",
                        "id": new_message_id(),
                        "ts": now_millis(),
                        "ext": {},
                        "machine_id": identity.machine_id,
                        "hmac": proof
                    });
                    send_transport_frame(sender, proof_frame).map_err(HandshakeError::Other)?;
                }
                "error" => {
                    let err_frame: ErrorFrame = serde_json::from_str(&text)
                        .map_err(|err| HandshakeError::Other(err.into()))?;
                    if err_frame.code == "AUTH_FAILED" {
                        return Err(HandshakeError::AuthFailed {
                            code: err_frame.code,
                            message: err_frame.message,
                        });
                    }
                    return Err(HandshakeError::Other(anyhow!(
                        "backend error during gRPC handshake (code={}): {}",
                        err_frame.code,
                        err_frame.message
                    )));
                }
                other => warn!(frame_type = other, "Unexpected frame during gRPC handshake"),
            }
        }
    }

    async fn start_grpc_data_attachment(
        &self,
        meta: &SessionMeta,
    ) -> Result<Option<GrpcDataAttachment>> {
        let Some(endpoint) = self.args.grpc_data_url.clone() else {
            return Ok(None);
        };

        info!(endpoint = %endpoint, "Attaching gRPC data stream");
        let (frame_tx, mut frame_rx) = mpsc::channel::<Value>(128);
        let (envelope_tx, envelope_rx) = mpsc::channel::<BudEnvelope>(128);
        let mut writer = SetupWriter(Some(task::spawn_local(async move {
            while let Some(frame) = frame_rx.recv().await {
                let envelope = match json_frame_to_data_envelope(&frame) {
                    Ok(envelope) => envelope,
                    Err(err) => {
                        warn!(error = %err, "Failed to encode gRPC data BudEnvelope");
                        break;
                    }
                };
                if envelope_tx.send(envelope).await.is_err() {
                    break;
                }
            }
        })));

        let mut streams = vec!["terminal_output", "localhost_http_proxy", "file_read"];
        if self.local_llm_manager.capability().is_some() {
            streams.push(LOCAL_LLM_HTTP_STREAM_TYPE);
        }

        let attach_frame = json!({
            "proto": PROTO_VERSION,
            "type": "data_attach",
            "id": new_message_id(),
            "ts": now_millis(),
            "ext": {},
            "machine_id": &meta.machine_id,
            "device_session_id": &meta.session_id,
            "streams": streams,
            "max_chunk_bytes": 16 * 1024,
        });
        if frame_tx.send(attach_frame).await.is_err() {
            drop(frame_tx);
            writer.shutdown().await;
            bail!("gRPC data writer stopped before attach");
        }

        let mut stream = match connection_stage(
            "grpc_data",
            "attachment_setup",
            self.connection_budgets.data_attachment,
            connect_data_stream(&endpoint, ReceiverStream::new(envelope_rx)),
        )
        .await
        {
            Ok(stream) => stream,
            Err(err) => {
                drop(frame_tx);
                writer.shutdown().await;
                return Err(err);
            }
        };

        let reader_frame_tx = frame_tx.clone();
        let proxy_manager = self.proxy_manager.clone();
        let file_manager = self.file_manager.clone();
        let local_llm_manager = self.local_llm_manager.clone();
        let reader_handle = task::spawn_local(async move {
            loop {
                match stream.message().await {
                    Ok(Some(envelope)) => match envelope_to_json_text(&envelope) {
                        Ok(text) => {
                            let envelope: std::result::Result<Envelope, _> =
                                serde_json::from_str(&text);
                            match envelope {
                                Ok(envelope) if envelope.kind == "data_attach_ack" => {
                                    info!("gRPC data stream attached");
                                }
                                Ok(envelope) if envelope.kind == "stream_credit" => {
                                    match serde_json::from_str::<StreamCreditFrame>(&text) {
                                        Ok(frame) => {
                                            tracing::debug!(
                                                stream_id = %frame.stream_id,
                                                receive_offset = frame.receive_offset,
                                                credit_bytes = frame.credit_bytes,
                                                "gRPC data stream credit received"
                                            );
                                            proxy_manager.apply_credit(frame.clone()).await;
                                            file_manager.apply_credit(frame.clone()).await;
                                            local_llm_manager.apply_credit(frame).await;
                                        }
                                        Err(err) => warn!(
                                            error = %err,
                                            "Failed to parse gRPC data stream_credit frame"
                                        ),
                                    }
                                }
                                Ok(envelope) if envelope.kind == "stream_data" => {
                                    match serde_json::from_str::<StreamDataFrame>(&text) {
                                        Ok(frame) => {
                                            if !proxy_manager.apply_data(frame.clone()).await
                                                && !local_llm_manager
                                                    .apply_data(frame.clone())
                                                    .await
                                            {
                                                warn!(
                                                    stream_id = %frame.stream_id,
                                                    stream_type = %frame.stream_type,
                                                    "Rejecting unsupported inbound gRPC data stream"
                                                );
                                                let reset = json!({
                                                    "proto": PROTO_VERSION,
                                                    "type": "stream_reset",
                                                    "id": new_message_id(),
                                                    "ts": now_millis(),
                                                    "ext": {},
                                                    "stream_id": frame.stream_id,
                                                    "reason": "protocol_error",
                                                    "error": {
                                                        "code": "UNSUPPORTED_STREAM",
                                                        "message": "daemon has no adapter for this stream type",
                                                        "retryable": false
                                                    }
                                                });
                                                if reader_frame_tx.send(reset).await.is_err() {
                                                    break;
                                                }
                                            }
                                        }
                                        Err(err) => warn!(
                                            error = %err,
                                            "Failed to parse gRPC data stream_data frame"
                                        ),
                                    }
                                }
                                Ok(envelope) if envelope.kind == "stream_reset" => {
                                    match serde_json::from_str::<StreamResetFrame>(&text) {
                                        Ok(frame) => {
                                            warn!(
                                                stream_id = %frame.stream_id,
                                                reason = %frame.reason,
                                                "gRPC data runtime stream reset"
                                            );
                                            proxy_manager.apply_reset(frame.clone()).await;
                                            file_manager.apply_reset(frame.clone()).await;
                                            local_llm_manager.apply_reset(frame).await;
                                        }
                                        Err(err) => warn!(
                                            error = %err,
                                            "Failed to parse gRPC data stream_reset frame"
                                        ),
                                    }
                                }
                                Ok(envelope) if envelope.kind == "stream_close" => {
                                    match serde_json::from_str::<StreamCloseFrame>(&text) {
                                        Ok(frame) => tracing::debug!(
                                            stream_id = %frame.stream_id,
                                            final_offset = frame.final_offset,
                                            "gRPC data runtime stream closed"
                                        ),
                                        Err(err) => warn!(
                                            error = %err,
                                            "Failed to parse gRPC data stream_close frame"
                                        ),
                                    }
                                }
                                Ok(envelope) if envelope.kind == "error" => {
                                    warn!(frame = %text, "gRPC data stream error frame received");
                                }
                                Ok(envelope) => {
                                    warn!(frame_type = %envelope.kind, "Unhandled gRPC data stream frame");
                                }
                                Err(err) => {
                                    warn!(error = %err, "Failed to parse gRPC data stream frame");
                                }
                            }
                        }
                        Err(err) => {
                            warn!(error = %err, "Failed to decode gRPC data stream envelope");
                            break;
                        }
                    },
                    Ok(None) => break,
                    Err(err) => {
                        warn!(error = %err, "gRPC data stream read error");
                        break;
                    }
                }
            }
        });

        Ok(Some(GrpcDataAttachment {
            sender: frame_tx,
            writer_handle: writer.take(),
            reader_handle,
        }))
    }

    async fn run_grpc_session(
        &self,
        sender: TransportSender,
        mut stream: GrpcControlStream,
        meta: SessionMeta,
        writer_handle: task::JoinHandle<()>,
        data_attachment: Option<GrpcDataAttachment>,
    ) -> Result<()> {
        let mut interval = time::interval(Duration::from_secs(meta.heartbeat_sec.max(5)));

        self.browser_manager.connect(meta.session_id.clone());
        self.run_executor.set_sender(sender.clone()).await;
        self.terminal_manager.set_sender(sender.clone()).await;
        if let Err(err) = self.send_reconnect_report(&sender, &meta).await {
            self.shutdown_grpc_session(sender, writer_handle, data_attachment)
                .await;
            return Err(err);
        }

        loop {
            tokio::select! {
                _ = interval.tick() => {
                    let heartbeat = json!({
                        "proto": PROTO_VERSION,
                        "type": "heartbeat",
                        "id": new_message_id(),
                        "ts": now_millis(),
                        "ext": {},
                        "session_id": meta.session_id
                    });
                    if let Err(err) = send_transport_frame(&sender, heartbeat) {
                        self.shutdown_grpc_session(sender, writer_handle, data_attachment).await;
                        return Err(err);
                    }
                }
                message = stream.message() => {
                    match message {
                        Ok(Some(envelope)) => {
                            let text = match envelope_to_json_text(&envelope) {
                                Ok(text) => text,
                                Err(err) => {
                                    self.shutdown_grpc_session(sender, writer_handle, data_attachment).await;
                                    return Err(err);
                                }
                            };
                            if let Err(err) = self.handle_server_frame(&text, &sender).await {
                                self.shutdown_grpc_session(sender, writer_handle, data_attachment).await;
                                return Err(err);
                            }
                        }
                        Ok(None) => {
                            if self.debug_enabled {
                                info!("gRPC control stream ended; reconnecting");
                            }
                            self.shutdown_grpc_session(sender, writer_handle, data_attachment).await;
                            return Ok(());
                        }
                        Err(err) => {
                            if self.debug_enabled {
                                info!(error = %err, "gRPC control read error; reconnecting soon");
                            }
                            self.shutdown_grpc_session(sender, writer_handle, data_attachment).await;
                            return Err(err.into());
                        }
                    }
                }
            }
        }
    }

    async fn shutdown_grpc_session(
        &self,
        sender: TransportSender,
        writer_handle: task::JoinHandle<()>,
        data_attachment: Option<GrpcDataAttachment>,
    ) {
        self.cleanup_transport_bound_tasks("grpc_session_shutdown")
            .await;
        self.run_executor.clear_sender().await;
        self.terminal_manager.clear_sender().await;
        drop(sender);
        if let Some(data_attachment) = data_attachment {
            data_attachment.shutdown().await;
        }
        writer_handle.abort();
        let _ = writer_handle.await;
    }

    async fn cleanup_transport_bound_tasks(&self, reason: &str) {
        self.mirror.stop().await;
        self.browser_manager.disconnect();
        let proxy_summary = self
            .proxy_manager
            .abort_all_for_transport_disconnect(reason)
            .await;
        let file_summary = self
            .file_manager
            .abort_all_for_transport_disconnect(reason)
            .await;
        let local_llm_summary = self
            .local_llm_manager
            .abort_all_for_transport_disconnect(reason)
            .await;
        if proxy_summary.streams > 0
            || proxy_summary.websocket_sessions > 0
            || file_summary.streams > 0
            || local_llm_summary.streams > 0
        {
            info!(
                reason = %reason,
                proxy_streams = proxy_summary.streams,
                proxy_websocket_sessions = proxy_summary.websocket_sessions,
                file_streams = file_summary.streams,
                local_llm_streams = local_llm_summary.streams,
                "canceled transport-bound daemon tasks"
            );
        }
    }

    async fn shutdown_websocket_session(
        &self,
        sender: TransportSender,
        writer_handle: task::JoinHandle<()>,
        reason: &str,
    ) {
        info!(reason = %reason, "shutting down WebSocket session transport");
        self.cleanup_transport_bound_tasks(reason).await;
        self.run_executor.clear_sender().await;
        self.terminal_manager.clear_sender().await;
        drop(sender);
        writer_handle.abort();
        let _ = writer_handle.await;
        info!(reason = %reason, "WebSocket session transport cleanup complete");
    }

    async fn perform_handshake(
        &mut self,
        stream: WebSocketStream<MaybeTlsStream<TcpStream>>,
    ) -> std::result::Result<
        (WebSocketStream<MaybeTlsStream<TcpStream>>, SessionMeta),
        HandshakeError,
    > {
        let (stream, ack, binary) = connection_stage(
            "websocket",
            "authentication",
            self.connection_budgets.authentication,
            self.exchange_websocket_hello(stream),
        )
        .await?;
        let meta = self.accept_hello_ack(ack, binary).await?;
        Ok((stream, meta))
    }

    // Keep disk persistence outside the network deadline: cancelling a truncate/
    // write midway could destroy an otherwise valid enrollment credential.
    async fn accept_hello_ack(
        &mut self,
        ack: HelloAckFrame,
        envelope_binary: bool,
    ) -> std::result::Result<SessionMeta, HandshakeError> {
        if let Some(secret) = ack.device_secret {
            let identity = DeviceIdentity {
                machine_id: ack.machine_id.clone(),
                device_secret: secret,
                server_url: self.args.server.clone(),
                name: self.device_name.clone(),
                default_cwd: self.default_cwd.clone(),
            };
            persist_identity(&self.identity_path, &identity).await?;
            self.identity = Some(identity);
            self.args.token = None;
        } else if self.identity.is_none() {
            return Err(anyhow!("hello_ack missing device_secret during enrollment").into());
        }
        Ok(SessionMeta {
            machine_id: ack.machine_id,
            session_id: ack.session_id,
            heartbeat_sec: ack.heartbeat_sec.unwrap_or(DEFAULT_HEARTBEAT_SEC),
            envelope_binary,
        })
    }

    async fn exchange_websocket_hello(
        &mut self,
        mut stream: WebSocketStream<MaybeTlsStream<TcpStream>>,
    ) -> std::result::Result<
        (
            WebSocketStream<MaybeTlsStream<TcpStream>>,
            HelloAckFrame,
            bool,
        ),
        HandshakeError,
    > {
        let hello_frame = self
            .build_hello_frame(HelloTransportMode::WebSocket)
            .map_err(HandshakeError::Other)?;
        stream
            .send(Message::Binary(
                encode_bud_frame(&hello_frame).map_err(HandshakeError::Other)?,
            ))
            .await
            .map_err(|err| HandshakeError::Other(err.into()))?;

        let mut envelope_binary = false;
        loop {
            let Some(msg) = stream.next().await else {
                return Err(HandshakeError::Other(anyhow!(
                    "connection closed before handshake completed"
                )));
            };
            let text = match msg {
                Ok(Message::Text(text)) => text,
                Ok(Message::Binary(bytes)) => {
                    envelope_binary = true;
                    decode_bud_frame(&bytes).map_err(HandshakeError::Other)?
                }
                Ok(Message::Ping(payload)) => {
                    stream
                        .send(Message::Pong(payload))
                        .await
                        .map_err(|err| HandshakeError::Other(err.into()))?;
                    continue;
                }
                Ok(Message::Close(frame)) => {
                    return Err(HandshakeError::Other(anyhow!(
                        "connection closed during handshake: {:?}",
                        frame
                    )));
                }
                Err(err) => return Err(HandshakeError::Other(err.into())),
                _ => continue,
            };

            let envelope: Envelope =
                serde_json::from_str(&text).map_err(|err| HandshakeError::Other(err.into()))?;
            validate_inbound_envelope_proto(&envelope).map_err(HandshakeError::Other)?;
            match envelope.kind.as_str() {
                "hello_ack" => {
                    let ack: HelloAckFrame = serde_json::from_str(&text)
                        .map_err(|err| HandshakeError::Other(err.into()))?;
                    return Ok((stream, ack, envelope_binary));
                }
                "hello_challenge" => {
                    let challenge: HelloChallengeFrame = serde_json::from_str(&text)
                        .map_err(|err| HandshakeError::Other(err.into()))?;
                    let identity = self.identity.as_ref().ok_or_else(|| {
                        HandshakeError::Other(anyhow!("no identity available for challenge"))
                    })?;
                    let proof = compute_hmac(&identity.device_secret, &challenge.nonce)
                        .map_err(HandshakeError::Other)?;
                    let proof_frame = json!({
                        "proto": PROTO_VERSION,
                        "type": "hello_proof",
                        "id": new_message_id(),
                        "ts": now_millis(),
                        "ext": {},
                        "machine_id": identity.machine_id,
                        "hmac": proof
                    });
                    let proof_message = if envelope_binary {
                        Message::Binary(
                            encode_bud_frame(&proof_frame).map_err(HandshakeError::Other)?,
                        )
                    } else {
                        Message::Text(
                            serde_json::to_string(&proof_frame)
                                .map_err(|err| HandshakeError::Other(err.into()))?,
                        )
                    };
                    stream
                        .send(proof_message)
                        .await
                        .map_err(|err| HandshakeError::Other(err.into()))?;
                }
                "error" => {
                    let err_frame: ErrorFrame = serde_json::from_str(&text)
                        .map_err(|err| HandshakeError::Other(err.into()))?;
                    if err_frame.code == "AUTH_FAILED" {
                        return Err(HandshakeError::AuthFailed {
                            code: err_frame.code,
                            message: err_frame.message,
                        });
                    }
                    return Err(HandshakeError::Other(anyhow!(
                        "backend error during handshake (code={}): {}",
                        err_frame.code,
                        err_frame.message
                    )));
                }
                other => warn!(frame_type = other, "Unexpected frame during handshake"),
            };
        }
    }

    async fn run_session(
        &self,
        stream: WebSocketStream<MaybeTlsStream<TcpStream>>,
        meta: SessionMeta,
    ) -> Result<()> {
        let mut interval = time::interval(Duration::from_secs(meta.heartbeat_sec.max(5)));
        let (write, mut read) = stream.split();
        let (tx, mut rx) = mpsc::unbounded_channel::<Message>();
        let sender = TransportSender::websocket(tx, meta.envelope_binary);

        let writer_handle = task::spawn_local(async move {
            let mut sink = write;
            while let Some(message) = rx.recv().await {
                if let Err(err) = sink.send(message).await {
                    warn!(error = %err, "Failed to send WS frame");
                    break;
                }
            }
        });

        self.browser_manager.connect(meta.session_id.clone());
        self.run_executor.set_sender(sender.clone()).await;
        self.terminal_manager.set_sender(sender.clone()).await;
        if let Err(err) = self.send_reconnect_report(&sender, &meta).await {
            self.shutdown_websocket_session(sender, writer_handle, "reconnect_report_send_failed")
                .await;
            return Err(err);
        }

        loop {
            tokio::select! {
                _ = interval.tick() => {
                    let heartbeat = json!({
                        "proto": PROTO_VERSION,
                        "type": "heartbeat",
                        "id": new_message_id(),
                        "ts": now_millis(),
                        "ext": {},
                        "session_id": meta.session_id
                    });
                    if let Err(err) = send_transport_frame(&sender, heartbeat) {
                        self.shutdown_websocket_session(
                            sender,
                            writer_handle,
                            "heartbeat_send_failed",
                        )
                        .await;
                        return Err(err);
                    }
                }
                msg = read.next() => {
                    match msg {
                        Some(Ok(Message::Text(text))) => {
                            if let Err(err) = self.handle_server_frame(&text, &sender).await {
                                self.shutdown_websocket_session(
                                    sender,
                                    writer_handle,
                                    "server_frame_error",
                                )
                                .await;
                                return Err(err);
                            }
                        }
                        Some(Ok(Message::Binary(bytes))) => {
                            let text = match decode_bud_frame(&bytes) {
                                Ok(text) => text,
                                Err(err) => {
                                    self.shutdown_websocket_session(
                                        sender,
                                        writer_handle,
                                        "server_frame_decode_failed",
                                    )
                                    .await;
                                    return Err(err);
                                }
                            };
                            if let Err(err) = self.handle_server_frame(&text, &sender).await {
                                self.shutdown_websocket_session(
                                    sender,
                                    writer_handle,
                                    "server_frame_error",
                                )
                                .await;
                                return Err(err);
                            }
                        }
                        Some(Ok(Message::Ping(payload))) => {
                            if let Err(err) = send_transport_message(&sender, Message::Pong(payload)) {
                                self.shutdown_websocket_session(
                                    sender,
                                    writer_handle,
                                    "pong_send_failed",
                                )
                                .await;
                                return Err(err);
                            }
                        }
                        Some(Ok(Message::Close(frame))) => {
                            info!(?frame, "Server closed connection");
                            self.shutdown_websocket_session(
                                sender,
                                writer_handle,
                                "server_close",
                            )
                            .await;
                            return Ok(());
                        }
                        Some(Ok(_)) => {}
                        Some(Err(err)) => {
                            if self.debug_enabled {
                                info!(error = %err, "WS read error; reconnecting soon");
                            }
                            self.shutdown_websocket_session(
                                sender,
                                writer_handle,
                                "websocket_read_error",
                            )
                            .await;
                            return Err(err.into());
                        }
                        None => {
                            if self.debug_enabled {
                                info!("WS stream ended; reconnecting");
                            }
                            self.shutdown_websocket_session(
                                sender,
                                writer_handle,
                                "websocket_stream_ended",
                            )
                            .await;
                            return Ok(());
                        }
                    }
                }
            }
        }
    }

    async fn handle_server_frame(&self, text: &str, sender: &TransportSender) -> Result<()> {
        let envelope: Envelope = serde_json::from_str(text)?;
        validate_inbound_envelope_proto(&envelope)?;
        match envelope.kind.as_str() {
            "cli_bound" | "cli_result" => {
                if text.len() <= crate::cli::MAX_RESPONSE {
                    self.terminal_manager
                        .handle_cli_frame(serde_json::from_str(text)?)
                        .await;
                }
            }
            "bud_mirror_set" => self.mirror.receive(text, sender.clone()).await,
            "listener_watch" => {
                self.proxy_manager
                    .watch_listeners(text, sender.clone())
                    .await?;
            }
            "browser_command" => {
                let value: Value = serde_json::from_str(text)?;
                if value["browser_version"] != 1
                    || !browser_command_size_allowed(&value, text.len())
                {
                    return Ok(());
                }
                let Ok(request) =
                    serde_json::from_value::<crate::browser::Request>(value["request"].clone())
                else {
                    return Ok(());
                };
                let manager = self.browser_manager.clone();
                let sender = sender.clone();
                task::spawn_local(async move {
                    let reply = manager.execute(request).await;
                    let frame = json!({"proto":PROTO_VERSION, "type":"browser_result",
                        "id":new_message_id(), "ts":now_millis(), "ext":{},
                        "browser_version":1, "result":reply});
                    let _ = send_transport_frame(&sender, frame);
                });
            }
            "run" => {
                let frame: RunFrame = serde_json::from_str(text)?;
                self.handle_run_frame(frame).await?;
            }
            // Terminal handlers are spawned, never awaited inline (review
            // finding D-H1): `terminal_send` with `await: "command"` can run
            // for a long time and must not block heartbeats, credits, or
            // other sessions. Per-session ordering is enforced inside the
            // manager (per-session mutex + LocalSet spawn order).
            "terminal_ensure" => {
                let frame: TerminalEnsureFrame = serde_json::from_str(text)?;
                info!(
                    message_id = %frame.envelope.id,
                    session_id = %frame.session_id,
                    "terminal_ensure received"
                );
                let manager = self.terminal_manager.clone();
                task::spawn_local(async move {
                    if let Err(err) = manager.handle_ensure(frame).await {
                        warn!(error = %err, "terminal_ensure handling failed");
                    }
                });
            }
            "terminal_input" => {
                let frame: TerminalInputFrame = serde_json::from_str(text)?;
                let manager = self.terminal_manager.clone();
                task::spawn_local(async move {
                    if let Err(err) = manager.handle_input(frame).await {
                        warn!(error = %err, "terminal_input handling failed");
                    }
                });
            }
            "terminal_resize" => {
                let frame: TerminalResizeFrame = serde_json::from_str(text)?;
                let manager = self.terminal_manager.clone();
                task::spawn_local(async move {
                    if let Err(err) = manager.handle_resize(frame).await {
                        warn!(error = %err, "terminal_resize handling failed");
                    }
                });
            }
            "terminal_close" => {
                let frame: TerminalCloseFrame = serde_json::from_str(text)?;
                let manager = self.terminal_manager.clone();
                task::spawn_local(async move {
                    if let Err(err) = manager.handle_close(frame).await {
                        warn!(error = %err, "terminal_close handling failed");
                    }
                });
            }
            "terminal_send" => {
                let frame: TerminalSendFrame = serde_json::from_str(text)?;
                let manager = self.terminal_manager.clone();
                task::spawn_local(async move {
                    if let Err(err) = manager.handle_send(frame).await {
                        warn!(error = %err, "terminal_send handling failed");
                    }
                });
            }
            "terminal_observe" => {
                let frame: TerminalObserveFrame = serde_json::from_str(text)?;
                let manager = self.terminal_manager.clone();
                task::spawn_local(async move {
                    if let Err(err) = manager.handle_observe(frame).await {
                        warn!(error = %err, "terminal_observe handling failed");
                    }
                });
            }
            "terminal_grid_watch" => {
                let frame: TerminalGridWatchFrame = serde_json::from_str(text)?;
                let manager = self.terminal_manager.clone();
                task::spawn_local(async move {
                    if let Err(err) = manager.handle_grid_watch(frame).await {
                        warn!(error = %err, "terminal_grid_watch handling failed");
                    }
                });
            }
            "proxy_open" => {
                let frame: ProxyOpenFrame = serde_json::from_str(text)?;
                self.proxy_manager
                    .handle_open(frame, sender.clone(), self.proxy_http_client.clone())
                    .await;
            }
            "proxy_ws_open" => {
                let frame: ProxyWebSocketOpenFrame = serde_json::from_str(text)?;
                self.proxy_manager.handle_ws_open(frame, sender.clone());
            }
            "proxy_ws_message" => {
                let frame: ProxyWebSocketMessageFrame = serde_json::from_str(text)?;
                self.proxy_manager.apply_ws_message(frame).await;
            }
            "proxy_ws_close" => {
                let frame: ProxyWebSocketCloseFrame = serde_json::from_str(text)?;
                self.proxy_manager.apply_ws_close(frame).await;
            }
            "proxy_ws_error" => {
                let frame: ProxyWebSocketErrorFrame = serde_json::from_str(text)?;
                self.proxy_manager.apply_ws_error(frame).await;
            }
            "file_open" => {
                let frame: FileOpenFrame = serde_json::from_str(text)?;
                let has_resolution_hint = frame
                    .resolution_hint
                    .as_ref()
                    .is_some_and(|hint| hint.kind == "host_cwd" && hint.host_cwd.is_some());
                let terminal_cwd = match (has_resolution_hint, frame.terminal_session_id.as_deref())
                {
                    (true, _) => None,
                    (false, Some(session_id)) => {
                        self.terminal_manager
                            .fresh_pane_cwd_for_session(session_id)
                            .await
                    }
                    (false, None) => None,
                };
                self.file_manager
                    .handle_open(frame, sender.clone(), terminal_cwd);
            }
            "file_resolve" => {
                let frame: FileResolveFrame = serde_json::from_str(text)?;
                self.file_manager.handle_resolve(frame, sender.clone());
            }
            "local_llm_open" => {
                let frame: LocalLlmOpenFrame = serde_json::from_str(text)?;
                self.local_llm_manager
                    .handle_open(frame, sender.clone())
                    .await;
            }
            "stream_credit" => {
                let frame: StreamCreditFrame = serde_json::from_str(text)?;
                tracing::debug!(
                    stream_id = %frame.stream_id,
                    receive_offset = frame.receive_offset,
                    credit_bytes = frame.credit_bytes,
                    "WebSocket stream credit received"
                );
                self.proxy_manager.apply_credit(frame.clone()).await;
                self.file_manager.apply_credit(frame.clone()).await;
                self.local_llm_manager.apply_credit(frame).await;
            }
            "stream_data" => {
                let frame: StreamDataFrame = serde_json::from_str(text)?;
                if !self.proxy_manager.apply_data(frame.clone()).await
                    && !self.local_llm_manager.apply_data(frame.clone()).await
                {
                    warn!(
                        stream_id = %frame.stream_id,
                        stream_type = %frame.stream_type,
                        "Rejecting unsupported inbound WebSocket data stream"
                    );
                    let reset = json!({
                        "proto": PROTO_VERSION,
                        "type": "stream_reset",
                        "id": new_message_id(),
                        "ts": now_millis(),
                        "ext": {},
                        "stream_id": frame.stream_id,
                        "reason": "protocol_error",
                        "error": {
                            "code": "UNSUPPORTED_STREAM",
                            "message": "daemon has no adapter for this stream type",
                            "retryable": false
                        }
                    });
                    send_transport_frame(sender, reset)?;
                }
            }
            "stream_reset" => {
                let frame: StreamResetFrame = serde_json::from_str(text)?;
                warn!(
                    stream_id = %frame.stream_id,
                    reason = %frame.reason,
                    "WebSocket runtime stream reset"
                );
                self.proxy_manager.apply_reset(frame.clone()).await;
                self.file_manager.apply_reset(frame.clone()).await;
                self.local_llm_manager.apply_reset(frame).await;
            }
            "stream_close" => {
                let frame: StreamCloseFrame = serde_json::from_str(text)?;
                tracing::debug!(
                    stream_id = %frame.stream_id,
                    final_offset = frame.final_offset,
                    "WebSocket runtime stream closed"
                );
            }
            "error" => {
                let err: ErrorFrame = serde_json::from_str(text)?;
                warn!(code = %err.code, message = %err.message, "Backend error");
            }
            "reconciliation_decision" => {
                let value: Value = serde_json::from_str(text)?;
                let operation_count = value
                    .get("operations")
                    .and_then(Value::as_array)
                    .map(Vec::len)
                    .unwrap_or(0);
                let stream_count = value
                    .get("streams")
                    .and_then(Value::as_array)
                    .map(Vec::len)
                    .unwrap_or(0);
                info!(
                    operation_count,
                    stream_count, "reconnect reconciliation decision received"
                );
            }
            "log_ack" | "hello_ack" | "hello_challenge" => {}
            other => warn!(frame_type = other, "Unhandled frame type"),
        }
        Ok(())
    }

    async fn send_reconnect_report(
        &self,
        sender: &TransportSender,
        meta: &SessionMeta,
    ) -> Result<()> {
        // The daemon keeps no reconciliation journal: nothing ever wrote one,
        // so the report carries empty lists and the service treats every
        // operation and stream it knows about as unreported. Terminal
        // sessions are read from the holders that answer right now; the
        // service marks any other started terminal of this machine lost.
        let empty: Vec<Value> = Vec::new();
        let terminal_sessions = self.terminal_manager.live_session_ids().await;

        let report = json!({
            "proto": PROTO_VERSION,
            "type": "reconnect_report",
            "id": new_message_id(),
            "ts": now_millis(),
            "ext": {},
            "machine_id": &meta.machine_id,
            "device_session_id": &meta.session_id,
            "operations": &empty,
            "streams": &empty,
            "terminal_sessions": &terminal_sessions,
            "local_policy_version": Value::Null,
        });
        send_transport_frame(sender, report)
    }

    async fn handle_run_frame(&self, frame: RunFrame) -> Result<()> {
        let mut env = frame.env.unwrap_or_default();
        env.entry("CI".into()).or_insert_with(|| "1".into());
        env.entry("LANG".into()).or_insert_with(|| "C.UTF-8".into());
        env.entry("GIT_ASKPASS".into())
            .or_insert_with(|| "/bin/true".into());

        let command = self
            .run_executor
            .prepare_command(
                frame.run_id.clone(),
                frame.cmd.clone(),
                frame.cwd.clone(),
                env,
                frame.timeout_ms.unwrap_or(30 * 60 * 1000),
            )
            .await?;

        info!(
            run_id = %command.run_id,
            cmd = %command.cmd,
            cwd = %command.cwd.display(),
            "Received run frame from backend"
        );

        self.run_executor.enqueue(command).await?;
        Ok(())
    }

    /// `bud claim`: run the device-claim flow and exit instead of
    /// connecting — lets the installer complete the interactive claim in the
    /// foreground and then hand the daemon to the background service.
    pub async fn claim_only(mut self) -> Result<()> {
        self.installation_id = load_or_create_installation_id(&self.installation_id_path).await?;
        self.identity = load_identity(&self.identity_path).await?;
        if let Some(identity) = &self.identity {
            println!(
                "Already claimed as `{}` ({}). Nothing to do.",
                identity.name, identity.machine_id
            );
            return Ok(());
        }
        self.bootstrap_device_auth().await?;
        println!(
            "Identity saved to {}. Start Bud with `bud service install` (background) or `bud run` (foreground).",
            self.identity_path.display()
        );
        Ok(())
    }

    async fn clear_identity(&mut self) -> Result<()> {
        self.browser_manager.shutdown().await?;
        self.identity = None;
        clear_identity(&self.identity_path).await?;
        self.browser_manager = self.browser_manager.for_new_identity();
        info!(path = %self.identity_path.display(), "Removed invalid bud identity");
        Ok(())
    }

    async fn bootstrap_device_auth(&mut self) -> Result<()> {
        self.local_llm_manager.refresh_capability().await;
        let start = start_device_auth_flow(
            &self.http_client,
            &self.args.server,
            &self.installation_id,
            &self.device_name,
            self.device_capabilities(HelloTransportMode::WebSocket),
            self.args.claim_id.as_deref(),
        )
        .await?;
        if self.args.claim_id.is_some() {
            println!();
            println!("Redeeming Bud install claim. Waiting for approval...");
            println!();
        } else {
            print_device_claim_instructions(&start);
        }

        loop {
            let poll = poll_device_auth_flow(&self.http_client, &self.args.server, &start).await?;
            match poll.status.as_str() {
                "pending" => {
                    let wait_ms = poll
                        .poll_interval_ms
                        .or(start.poll_interval_ms)
                        .unwrap_or(2_000)
                        .max(500);
                    time::sleep(Duration::from_millis(wait_ms)).await;
                }
                "approved" => {
                    let machine_id = poll
                        .machine_id
                        .clone()
                        .ok_or_else(|| anyhow!("device auth response missing machine_id"))?;
                    let device_secret = poll
                        .device_secret
                        .clone()
                        .ok_or_else(|| anyhow!("device auth response missing device_secret"))?;
                    let identity = DeviceIdentity {
                        machine_id: machine_id.clone(),
                        device_secret,
                        server_url: self.args.server.clone(),
                        name: self.device_name.clone(),
                        default_cwd: self.default_cwd.clone(),
                    };
                    persist_identity(&self.identity_path, &identity).await?;
                    self.identity = Some(identity);
                    self.args.token = None;
                    self.args.claim_id = None;
                    println!();
                    println!("Device claim approved for Bud `{}`.", machine_id);
                    println!();
                    return Ok(());
                }
                "rejected" => {
                    bail!(
                        "device claim rejected{}",
                        poll.error_code
                            .as_ref()
                            .map(|code| format!(" ({})", code))
                            .unwrap_or_default()
                    );
                }
                "expired" => {
                    bail!(
                        "device claim expired before approval{}",
                        poll.expires_at
                            .as_ref()
                            .map(|value| format!(" at {}", value))
                            .unwrap_or_default()
                    );
                }
                "completed" => {
                    bail!("device claim already completed on another connection");
                }
                other => bail!("unknown device auth status: {}", other),
            }
        }
    }

    fn build_hello_frame(&self, transport_mode: HelloTransportMode) -> Result<Value> {
        let mut frame = Map::new();
        frame.insert("proto".into(), Value::String(PROTO_VERSION.into()));
        frame.insert("type".into(), Value::String("hello".into()));
        frame.insert("id".into(), Value::String(new_message_id()));
        frame.insert("ts".into(), Value::Number(Number::from(now_millis())));
        frame.insert("ext".into(), json!({}));
        frame.insert("name".into(), Value::String(self.device_name.clone()));
        frame.insert("os".into(), Value::String(std::env::consts::OS.into()));
        frame.insert("arch".into(), Value::String(std::env::consts::ARCH.into()));
        // The release identity (`v0.1.18`, or a git describe for dev builds),
        // not the crate version: Cargo.toml is not bumped per release, so
        // CARGO_PKG_VERSION would report 0.1.0 forever.
        frame.insert(
            "version".into(),
            Value::String(crate::version::release_version().into()),
        );
        frame.insert(
            "installation_id".into(),
            Value::String(self.installation_id.clone()),
        );
        frame.insert(
            "capabilities".into(),
            self.device_capabilities(transport_mode),
        );

        if let Some(identity) = &self.identity {
            frame.insert(
                "machine_id".into(),
                Value::String(identity.machine_id.clone()),
            );
        } else if let Some(token) = &self.args.token {
            frame.insert("token".into(), Value::String(token.clone()));
        } else {
            bail!("No device credential found and no enrollment token provided");
        }

        Ok(Value::Object(frame))
    }

    fn device_capabilities(&self, transport_mode: HelloTransportMode) -> Value {
        // Terminal support is native (stem, single binary): available
        // whenever it is enabled.
        let terminal_available = self.args.terminal_enabled;
        let websocket_mode = matches!(transport_mode, HelloTransportMode::WebSocket);
        let grpc_data_mode = matches!(transport_mode, HelloTransportMode::GrpcControl)
            && self.args.grpc_data_url.is_some();
        let stream_frames_supported = websocket_mode || grpc_data_mode;

        let mut capabilities = json!({
            "shell_default": self.terminal_manager.config.shell,
            "sessions": terminal_available,
            "terminal": terminal_available,
            "terminal_proto": TERMINAL_PROTO_VERSION,
            // §6.7.4 unified send: this daemon accepts `await:"auto"` and
            // reports readiness/gate facts. Services must not send `auto` to
            // daemons lacking it (an unknown await variant fails the frame
            // parse, which tears down the control connection).
            "terminal_send_auto": true,
            // `terminal_close` is answered `closed` with `info.close_confirmed`
            // only once the holder is verified gone (found through the on-disk
            // registry, so it holds across daemon restarts), and `close_failed`
            // otherwise. Without this capability the service must not treat a
            // `closed` status as proof.
            "terminal_close_confirmed": true,
            // `reconnect_report.terminal_sessions` lists the sessions whose
            // holder is alive, `terminal_ensure` spawns only with
            // `mode: "start"`, and a session with no holder is reported with
            // `terminal_status` `lost`. Without this capability an empty
            // session list means nothing.
            "terminal_session_report": terminal_available,
            "listeners": true,
            "bud_mirror": self.mirror.capability(),
            "bud_envelope": {
                "version": 1,
                "websocket_binary": true,
                "h2_grpc_control": matches!(transport_mode, HelloTransportMode::GrpcControl),
                "h2_data": grpc_data_mode,
                "stream_frames": stream_frames_supported
            },
            "proxy": {
                "localhost_http": stream_frames_supported,
                "localhost_websocket": websocket_mode,
                "methods": ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
                "default_target_host": "localhost",
                "target_hosts": ["localhost", "127.0.0.1", "::1"]
            },
            "files": {
                "workspace_read": stream_frames_supported,
                "roots": ["workspace"],
                "permissions": ["stat", "read", "range"],
                "resolve": {
                    "absolute_posix": true
                }
            },
        });
        if self.terminal_manager.cli_enabled() {
            capabilities["cli"] = json!({"version": crate::cli::VERSION, "operations": ["context","receipt","web_view.list","web_view.open","web_view.close","web_view.disable","browser.exec","browser.handoff","source.request","app.request","contacts.search","contacts.get","contacts.history","location.timeline","location.recent","location.visits","location.context","places.list","places.nearby","places.details","places.save","health.workouts","health.sleep","web.search","web.read","google.accounts","google.calendars","google.events","google.event","google.threads","google.thread","google.message","google.drafts","google.draft","google.labels","google.file","google.create-draft","google.star","google.resume","automation.list","automation.get","automation.history","automation.create-draft","automation.update-draft","automation.pause","automation.request-activation","automation.request-existing-contacts","thread.list-buds","thread.start","thread.send","thread.wait","thread.stop","content.read","content.publish"]});
        }
        if stream_frames_supported {
            if let Some(llm) = self.local_llm_manager.capability() {
                capabilities["llm"] = llm;
            }
        }
        capabilities["browser"] = self.browser_manager.capability();
        capabilities
    }
}

// JSON escaping can expand 64 KiB of cell source sixfold. The manager still
// enforces the decoded code limit; ordinary commands retain their smaller cap.
fn browser_command_size_allowed(frame: &Value, bytes: usize) -> bool {
    bytes
        <= if frame["request"]["command"]["action"] == "exec" {
            512 * 1024
        } else {
            24 * 1024
        }
}

async fn shutdown_signal() -> Result<()> {
    #[cfg(unix)]
    {
        let mut terminate =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
        tokio::select! {
            result = tokio::signal::ctrl_c() => result?,
            _ = terminate.recv() => {},
        }
    }
    #[cfg(not(unix))]
    tokio::signal::ctrl_c().await?;
    Ok(())
}

fn grpc_error_allows_websocket_fallback(err: &anyhow::Error) -> bool {
    !err.chain().any(|cause| {
        cause
            .to_string()
            .contains("gRPC handshake (code=AUTH_FAILED)")
    })
}

#[cfg(test)]
mod tests {
    use std::fs;

    use super::*;

    fn test_args(workspace: &std::path::Path) -> BudArgs {
        BudArgs {
            server: "ws://127.0.0.1:3000/ws".into(),
            grpc_control_url: None,
            grpc_data_url: None,
            token: None,
            claim_id: None,
            name: Some("bud-test".into()),
            cwd: Some(workspace.to_string_lossy().into_owned()),
            base_dir: Some(workspace.to_string_lossy().into_owned()),
            local: false,
            identity_file: Some(
                workspace
                    .join("identity.json")
                    .to_string_lossy()
                    .into_owned(),
            ),
            reconnect_base_sec: 1,
            terminal_enabled: false,
            terminal_base_dir: Some(workspace.join("terminal").to_string_lossy().into_owned()),
            terminal_cols: 80,
            terminal_rows: 24,
            local_llm_ds4_url: None,
            local_llm_url: None,
            local_llm_ds4_context_tokens: 100_000,
            local_llm_ds4_max_output_tokens: 384_000,
            debug: false,
            command: None,
        }
    }

    #[test]
    fn browser_cell_envelope_accepts_escaped_source_without_widening_other_commands() {
        let frame =
            json!({"request":{"command":{"action":"exec","code":"\u{0001}".repeat(64 * 1024)}}});
        let bytes = serde_json::to_string(&frame).unwrap().len();
        assert!(bytes > 24 * 1024);
        assert!(browser_command_size_allowed(&frame, bytes));
        assert!(!browser_command_size_allowed(&frame, 512 * 1024 + 1));
        assert!(!browser_command_size_allowed(
            &json!({"request":{"command":{"action":"open"}}}),
            bytes
        ));
    }

    #[tokio::test]
    async fn websocket_shutdown_does_not_wait_for_live_sender_clone() {
        let workspace = std::env::temp_dir().join(format!(
            "bud-websocket-shutdown-{}-{}",
            std::process::id(),
            now_millis()
        ));
        fs::create_dir_all(&workspace).expect("create test workspace");
        let app = BudApp::new(test_args(&workspace)).await;
        let (tx, mut rx) = mpsc::unbounded_channel::<Message>();
        let sender = TransportSender::websocket(tx, false);
        let extra_sender = sender.clone();
        let writer_handle = tokio::spawn(async move { while rx.recv().await.is_some() {} });

        time::timeout(
            Duration::from_secs(1),
            app.shutdown_websocket_session(sender, writer_handle, "test_server_close"),
        )
        .await
        .expect("shutdown completed without waiting for sender clone");

        assert!(send_transport_message(&extra_sender, Message::Close(None)).is_err());
        let _ = fs::remove_dir_all(workspace);
    }

    async fn connection_test_app(workspace: &std::path::Path, server: String) -> BudApp {
        let mut args = test_args(workspace);
        args.server = server;
        args.reconnect_base_sec = 0;
        let mut app = BudApp::new(args).await;
        app.connection_budgets = ConnectionBudgets {
            setup: Duration::from_millis(250),
            authentication: Duration::from_millis(250),
            data_attachment: Duration::from_millis(250),
        };
        let identity = DeviceIdentity {
            machine_id: "bud-timeout-test".into(),
            device_secret: "test-only-secret".into(),
            server_url: app.args.server.clone(),
            name: "test".into(),
            default_cwd: workspace.to_string_lossy().into_owned(),
        };
        persist_identity(&app.identity_path, &identity)
            .await
            .unwrap();
        app.identity = Some(identity);
        app
    }

    fn test_frame(kind: &str) -> Value {
        json!({"proto": PROTO_VERSION, "type": kind, "id": new_message_id(),
            "ts": now_millis(), "ext": {}})
    }

    fn test_ack() -> Value {
        let mut frame = test_frame("hello_ack");
        frame["machine_id"] = json!("bud-timeout-test");
        frame["session_id"] = json!("session-test");
        frame["heartbeat_sec"] = json!(30);
        frame
    }

    fn assert_transport_timeout<T>(result: std::result::Result<T, HandshakeError>) {
        match result {
            Err(HandshakeError::Other(error)) => assert!(error.to_string().contains("timed out")),
            _ => panic!("expected transport timeout, not success or authentication rejection"),
        }
    }

    #[tokio::test]
    async fn websocket_upgrade_and_tls_setup_timeout_dispose_socket() {
        use tokio::io::AsyncReadExt;
        for scheme in ["ws", "wss"] {
            let dir = tempfile::tempdir().unwrap();
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let mut app = connection_test_app(
                dir.path(),
                format!("{scheme}://{}/ws", listener.local_addr().unwrap()),
            )
            .await;
            let before = tokio::fs::read(&app.identity_path).await.unwrap();
            let peer = async {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut bytes = [0; 4096];
                // Consume request/ClientHello until the deadline drops the socket.
                while socket.read(&mut bytes).await.unwrap() != 0 {}
            };
            let attempt = async {
                let error = app.connect_once().await.unwrap_err();
                assert!(error.to_string().contains("transport_setup timed out"));
            };
            time::timeout(Duration::from_secs(3), async {
                tokio::join!(peer, attempt);
            })
            .await
            .unwrap();
            assert_eq!(tokio::fs::read(&app.identity_path).await.unwrap(), before);
        }
    }

    #[tokio::test]
    async fn websocket_auth_deadline_survives_silent_peer_challenge_and_ping_noise() {
        for challenge in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let mut app = connection_test_app(
                dir.path(),
                format!("ws://{}/ws", listener.local_addr().unwrap()),
            )
            .await;
            let before = tokio::fs::read(&app.identity_path).await.unwrap();
            let peer = async {
                let (socket, _) = listener.accept().await.unwrap();
                let mut ws = tokio_tungstenite::accept_async(socket).await.unwrap();
                let hello = ws.next().await.unwrap().unwrap();
                assert!(matches!(hello, Message::Binary(_)));
                if challenge {
                    let mut frame = test_frame("hello_challenge");
                    frame["nonce"] = json!("test-nonce");
                    ws.send(Message::Text(frame.to_string())).await.unwrap();
                    assert!(matches!(
                        ws.next().await.unwrap().unwrap(),
                        Message::Text(_)
                    ));
                    // Valid unexpected messages and pings must not refresh the budget.
                    loop {
                        if ws.send(Message::Ping(vec![1])).await.is_err() {
                            break;
                        }
                        if ws
                            .send(Message::Text(test_frame("log_ack").to_string()))
                            .await
                            .is_err()
                        {
                            break;
                        }
                        time::sleep(Duration::from_millis(10)).await;
                    }
                } else {
                    assert!(ws.next().await.is_none_or(|message| message.is_err()));
                }
            };
            let attempt = async {
                let error = app.connect_once().await.unwrap_err();
                assert!(error.to_string().contains("authentication timed out"));
            };
            time::timeout(Duration::from_secs(3), async {
                tokio::join!(peer, attempt);
            })
            .await
            .unwrap();
            assert_eq!(
                app.identity.as_ref().unwrap().machine_id,
                "bud-timeout-test"
            );
            assert_eq!(tokio::fs::read(&app.identity_path).await.unwrap(), before);
        }
    }

    #[tokio::test]
    async fn retry_loop_recovers_same_identity_and_keeps_healthy_idle_session() {
        task::LocalSet::new()
            .run_until(async {
                let dir = tempfile::tempdir().unwrap();
                let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
                let mut app = connection_test_app(
                    dir.path(),
                    format!("ws://{}/ws", listener.local_addr().unwrap()),
                )
                .await;
                let identity_path = app.identity_path.clone();
                let before = tokio::fs::read(&identity_path).await.unwrap();
                let peer = async {
                    // First upgrade is silent and must expire automatically.
                    let (mut first, _) = listener.accept().await.unwrap();
                    let mut bytes = [0; 4096];
                    use tokio::io::AsyncReadExt;
                    while first.read(&mut bytes).await.unwrap() != 0 {}
                    let (socket, _) = listener.accept().await.unwrap();
                    let mut ws = tokio_tungstenite::accept_async(socket).await.unwrap();
                    let Message::Binary(hello) = ws.next().await.unwrap().unwrap() else {
                        panic!("hello");
                    };
                    let hello: Value =
                        serde_json::from_str(&decode_bud_frame(&hello).unwrap()).unwrap();
                    assert_eq!(hello["machine_id"], "bud-timeout-test");
                    // Authentication delay succeeds within the budget.
                    time::sleep(Duration::from_millis(20)).await;
                    ws.send(Message::Text(test_ack().to_string()))
                        .await
                        .unwrap();
                    let Message::Text(report) = ws.next().await.unwrap().unwrap() else {
                        panic!("report");
                    };
                    let report: Value = serde_json::from_str(&report).unwrap();
                    assert_eq!(report["type"], "reconnect_report");
                    assert_eq!(report["machine_id"], "bud-timeout-test");
                    assert_eq!(report["device_session_id"], "session-test");
                    time::sleep(Duration::from_millis(800)).await;
                    ws.send(Message::Ping(vec![9])).await.unwrap();
                    loop {
                        match ws.next().await.unwrap().unwrap() {
                            Message::Pong(payload) => {
                                assert_eq!(payload, vec![9]);
                                break;
                            }
                            Message::Text(_) => {} // Immediate heartbeat is expected.
                            other => panic!("unexpected {other:?}"),
                        }
                    }
                    ws.close(None).await.unwrap();
                    // Accepting attempt three proves established teardown/retry returned.
                    let (_third, _) = listener.accept().await.unwrap();
                };
                time::timeout(Duration::from_secs(3), async {
                    tokio::select! {
                        _ = peer => {},
                        result = app.run_loop() => panic!("run loop ended: {result:?}"),
                    }
                })
                .await
                .unwrap();
                assert_eq!(tokio::fs::read(identity_path).await.unwrap(), before);
            })
            .await;
    }

    #[tokio::test]
    async fn grpc_auth_timeout_and_explicit_auth_failure_keep_distinct_policies() {
        let dir = tempfile::tempdir().unwrap();
        let mut app = connection_test_app(dir.path(), "ws://127.0.0.1/ws".into()).await;
        let (tx, mut rx) = mpsc::unbounded_channel();
        let sender = TransportSender::grpc(tx);
        let (in_tx, in_rx) = mpsc::channel(4);
        let mut stream = ReceiverStream::new(in_rx);
        let mut challenge = test_frame("hello_challenge");
        challenge["nonce"] = json!("test-nonce");
        in_tx
            .send(Ok(json_frame_to_envelope(&challenge).unwrap()))
            .await
            .unwrap();
        assert_transport_timeout(app.perform_grpc_handshake(&sender, &mut stream).await);
        assert_eq!(rx.recv().await.unwrap()["type"], "hello_proof");
        let mut rejection = test_frame("error");
        rejection["code"] = json!("AUTH_FAILED");
        rejection["message"] = json!("test rejection");
        in_tx
            .send(Ok(json_frame_to_envelope(&rejection).unwrap()))
            .await
            .unwrap();
        assert!(matches!(
            app.perform_grpc_handshake(&sender, &mut stream).await,
            Err(HandshakeError::AuthFailed { .. })
        ));
        assert!(!grpc_error_allows_websocket_fallback(&anyhow!(
            "backend error during gRPC handshake (code=AUTH_FAILED): test"
        )));
        assert!(grpc_error_allows_websocket_fallback(&anyhow!(
            "grpc_control authentication timed out"
        )));
        in_tx
            .send(Ok(json_frame_to_envelope(&test_ack()).unwrap()))
            .await
            .unwrap();
        let meta = app
            .perform_grpc_handshake(&sender, &mut stream)
            .await
            .ok()
            .unwrap();
        assert_eq!(meta.machine_id, "bud-timeout-test");
    }

    #[tokio::test]
    async fn grpc_silent_setup_and_optional_data_setup_return_without_writer_drain() {
        task::LocalSet::new()
            .run_until(async {
                let dir = tempfile::tempdir().unwrap();
                let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
                let endpoint = format!("http://{}", listener.local_addr().unwrap());
                let mut app = connection_test_app(dir.path(), "ws://127.0.0.1/ws".into()).await;
                let peer = async {
                    use tokio::io::AsyncReadExt;
                    for _ in 0..2 {
                        let (mut socket, _) = listener.accept().await.unwrap();
                        let mut bytes = [0; 4096];
                        while socket.read(&mut bytes).await.unwrap() != 0 {}
                    }
                };
                let attempts = async {
                    let error = app.connect_once_grpc(endpoint.clone()).await.unwrap_err();
                    assert!(error.to_string().contains("transport_setup timed out"));
                    app.args.grpc_data_url = Some(endpoint);
                    let meta = SessionMeta {
                        machine_id: "test".into(),
                        session_id: "test-session".into(),
                        heartbeat_sec: 30,
                        envelope_binary: true,
                    };
                    let error = app.start_grpc_data_attachment(&meta).await.err().unwrap();
                    assert!(error.to_string().contains("attachment_setup timed out"));
                };
                time::timeout(Duration::from_secs(3), async {
                    tokio::join!(peer, attempts);
                })
                .await
                .unwrap();
            })
            .await;
    }

    #[tokio::test]
    async fn cancelling_setup_aborts_writer_even_with_retained_sender() {
        task::LocalSet::new()
            .run_until(async {
                let (tx, mut rx) = mpsc::unbounded_channel::<Value>();
                let (started_tx, started_rx) = tokio::sync::oneshot::channel();
                let setup = task::spawn_local(async move {
                    let _writer = SetupWriter(Some(task::spawn_local(async move {
                        while rx.recv().await.is_some() {}
                    })));
                    started_tx.send(()).unwrap();
                    std::future::pending::<()>().await;
                });
                started_rx.await.unwrap();
                setup.abort();
                let _ = setup.await;
                time::timeout(Duration::from_secs(1), tx.closed())
                    .await
                    .unwrap();
            })
            .await;
    }

    #[tokio::test]
    async fn cancellation_disposes_pending_websocket_auth_and_grpc_setup() {
        task::LocalSet::new().run_until(async {
            for grpc in [false, true] {
                let dir = tempfile::tempdir().unwrap();
                let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
                let address = listener.local_addr().unwrap();
                let mut app = connection_test_app(dir.path(), format!("ws://{address}/ws")).await;
                app.connection_budgets.setup = Duration::from_secs(60);
                app.connection_budgets.authentication = Duration::from_secs(60);
                let before = tokio::fs::read(&app.identity_path).await.unwrap();
                let (ready_tx, ready_rx) = tokio::sync::oneshot::channel();
                let peer = async {
                    let (mut socket, _) = listener.accept().await.unwrap();
                    if grpc {
                        ready_tx.send(()).unwrap();
                        use tokio::io::AsyncReadExt;
                        let mut bytes = [0; 4096];
                        while socket.read(&mut bytes).await.unwrap() != 0 {}
                    } else {
                        let mut ws = tokio_tungstenite::accept_async(socket).await.unwrap();
                        ws.next().await.unwrap().unwrap(); // hello; no response
                        ready_tx.send(()).unwrap();
                        assert!(ws.next().await.is_none_or(|message| message.is_err()));
                    }
                };
                let cancel = async {
                    let attempt = async {
                        if grpc { app.connect_once_grpc(format!("http://{address}")).await }
                        else { app.connect_once_websocket().await }
                    };
                    tokio::select! {
                        result = attempt => panic!("attempt completed before cancellation: {result:?}"),
                        _ = ready_rx => {},
                    }
                };
                time::timeout(Duration::from_secs(3), async { tokio::join!(peer, cancel); }).await.unwrap();
                assert_eq!(tokio::fs::read(&app.identity_path).await.unwrap(), before);
            }
        }).await;
    }

    #[tokio::test]
    async fn enrollment_ack_is_persisted_after_network_deadline_and_auth_rejection_is_preserved() {
        let dir = tempfile::tempdir().unwrap();
        let mut app = connection_test_app(dir.path(), "ws://127.0.0.1/ws".into()).await;
        app.identity = None;
        app.args.token = Some("test-only-enrollment".into());
        let (tx, _rx) = mpsc::unbounded_channel();
        let sender = TransportSender::grpc(tx);
        let mut ack = test_ack();
        ack["device_secret"] = json!("new-test-secret");
        let mut stream = futures::stream::iter([Ok(json_frame_to_envelope(&ack).unwrap())]);
        let meta = app
            .perform_grpc_handshake(&sender, &mut stream)
            .await
            .ok()
            .unwrap();
        assert_eq!(meta.machine_id, "bud-timeout-test");
        assert!(app.args.token.is_none());
        assert_eq!(
            load_identity(&app.identity_path)
                .await
                .unwrap()
                .unwrap()
                .device_secret,
            "new-test-secret"
        );
        let before = tokio::fs::read(&app.identity_path).await.unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let peer = async {
            let (socket, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(socket).await.unwrap();
            ws.next().await.unwrap().unwrap();
            let mut frame = test_frame("error");
            frame["code"] = json!("AUTH_FAILED");
            frame["message"] = json!("test rejection");
            ws.send(Message::Text(frame.to_string())).await.unwrap();
        };
        let client = async {
            let (ws, _) = connect_async(format!("ws://{}/ws", listener.local_addr().unwrap()))
                .await
                .unwrap();
            assert!(matches!(
                app.perform_handshake(ws).await,
                Err(HandshakeError::AuthFailed { .. })
            ));
        };
        time::timeout(Duration::from_secs(3), async {
            tokio::join!(peer, client);
        })
        .await
        .unwrap();
        // Classification leaves invalidation to the existing explicit-rejection caller.
        assert_eq!(tokio::fs::read(&app.identity_path).await.unwrap(), before);
    }

    #[tokio::test]
    async fn grpc_setup_timeout_falls_back_to_authenticated_websocket() {
        task::LocalSet::new()
            .run_until(async {
                use tokio::io::AsyncReadExt;
                let dir = tempfile::tempdir().unwrap();
                let grpc_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
                let ws_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
                let mut app = connection_test_app(
                    dir.path(),
                    format!("ws://{}/ws", ws_listener.local_addr().unwrap()),
                )
                .await;
                app.args.grpc_control_url =
                    Some(format!("http://{}", grpc_listener.local_addr().unwrap()));
                let grpc_peer = async {
                    let (mut socket, _) = grpc_listener.accept().await.unwrap();
                    let mut bytes = [0; 4096];
                    while socket.read(&mut bytes).await.unwrap() != 0 {}
                };
                let ws_peer = async {
                    let (socket, _) = ws_listener.accept().await.unwrap();
                    let mut ws = tokio_tungstenite::accept_async(socket).await.unwrap();
                    ws.next().await.unwrap().unwrap();
                    ws.send(Message::Text(test_ack().to_string()))
                        .await
                        .unwrap();
                    let Message::Text(report) = ws.next().await.unwrap().unwrap() else {
                        panic!("report");
                    };
                    assert_eq!(
                        serde_json::from_str::<Value>(&report).unwrap()["type"],
                        "reconnect_report"
                    );
                    ws.close(None).await.unwrap();
                };
                time::timeout(Duration::from_secs(3), async {
                    let (_, _, result) = tokio::join!(grpc_peer, ws_peer, app.connect_once());
                    result.unwrap();
                })
                .await
                .unwrap();
                assert_eq!(
                    app.identity.as_ref().unwrap().machine_id,
                    "bud-timeout-test"
                );
            })
            .await;
    }
}

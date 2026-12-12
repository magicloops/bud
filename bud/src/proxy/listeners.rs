//! A TCP answer tells us about availability only. Never send an HTTP request,
//! follow a hostname off loopback, or infer an application identity here.
use super::identity::Proof;
use super::{
    json, new_message_id, now_millis, send_transport_frame, ProxyManager, TransportSender,
    PROTO_VERSION,
};
use anyhow::{ensure, Result};
use futures::{stream, StreamExt};
use serde::{Deserialize, Serialize};
use std::{collections::HashSet, io::ErrorKind, net::SocketAddr, time::Duration};
use tokio::{
    net::{lookup_host, TcpStream},
    time::{interval, timeout, MissedTickBehavior},
};

const MAX_ENDPOINTS: usize = 32;
const INTERVAL: Duration = Duration::from_secs(5);
const TIMEOUT: Duration = Duration::from_millis(400);

#[derive(Clone, Debug, Deserialize, Serialize, Hash, Eq, PartialEq)]
#[serde(deny_unknown_fields)]
struct Endpoint {
    target_host: String,
    target_port: u16,
    #[serde(skip_serializing)]
    app_id: Option<String>,
    #[serde(skip_serializing)]
    generation: Option<u32>,
}

#[derive(Deserialize)]
struct Watch {
    watch_id: String,
    endpoints: Vec<Endpoint>,
}

#[derive(Clone, Copy, Debug, Serialize, Eq, PartialEq)]
#[serde(rename_all = "snake_case")]
enum State {
    Running,
    Stopped,
    Unknown,
}

#[derive(Serialize, Debug, PartialEq)]
struct Observation {
    #[serde(flatten)]
    endpoint: Endpoint,
    state: State,
    ipv4: Option<State>,
    ipv6: Option<State>,
    #[serde(skip_serializing_if = "Option::is_none")]
    registration: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    verified: Option<bool>,
}

async fn connect(address: SocketAddr) -> State {
    if !address.ip().is_loopback() {
        return State::Unknown;
    }
    match timeout(TIMEOUT, TcpStream::connect(address)).await {
        Ok(Ok(_)) => State::Running,
        Ok(Err(e)) if e.kind() == ErrorKind::ConnectionRefused => State::Stopped,
        _ => State::Unknown,
    }
}

async fn observe(endpoint: Endpoint) -> Observation {
    let mut result = Observation {
        endpoint,
        state: State::Unknown,
        ipv4: None,
        ipv6: None,
        registration: None,
        verified: None,
    };
    let target = (&*result.endpoint.target_host, result.endpoint.target_port);
    let Ok(Ok(addresses)) = timeout(TIMEOUT, lookup_host(target)).await else {
        return result;
    };
    let addresses: HashSet<_> = addresses.collect();
    if addresses.is_empty()
        || addresses.len() > 2
        || addresses.iter().any(|a| !a.ip().is_loopback())
    {
        return result;
    }
    for address in addresses {
        let family = if address.is_ipv4() {
            &mut result.ipv4
        } else {
            &mut result.ipv6
        };
        *family = Some(connect(address).await);
    }
    let states = [result.ipv4, result.ipv6];
    result.state = if states.contains(&Some(State::Running)) {
        State::Running
    } else if states.contains(&Some(State::Unknown)) {
        State::Unknown
    } else {
        State::Stopped
    };
    result
}

impl ProxyManager {
    pub(super) async fn stop_listener_watch(&self) {
        if let Some(task) = self.listener_task.lock().await.take() {
            task.abort();
            let _ = task.await;
        }
        self.proofs.send_replace(Vec::new());
    }

    pub async fn watch_listeners(&self, text: &str, sender: TransportSender) -> Result<()> {
        self.stop_listener_watch().await;
        let watch: Watch = serde_json::from_str(text)?;
        ensure!(
            !watch.watch_id.is_empty() && watch.watch_id.len() <= 64,
            "invalid watch id"
        );
        ensure!(watch.endpoints.len() <= MAX_ENDPOINTS, "too many endpoints");
        let mut seen = HashSet::new();
        for endpoint in &watch.endpoints {
            ensure!(
                matches!(
                    endpoint.target_host.as_str(),
                    "localhost" | "127.0.0.1" | "::1"
                ) && endpoint.target_port != 0
                    && seen.insert((&endpoint.target_host, endpoint.target_port)),
                "invalid watch endpoint"
            );
        }
        // Replacing the watch must not clear a rejection of the same app generation.
        self.rejected.retain(|(id, generation)| {
            watch
                .endpoints
                .iter()
                .any(|e| e.app_id.as_ref() == Some(id) && e.generation == Some(*generation))
        });
        if !seen.is_empty() {
            *self.listener_task.lock().await = Some(tokio::spawn(run(self.clone(), watch, sender)));
        }
        Ok(())
    }
}

async fn verify(
    manager: &ProxyManager,
    endpoint: Endpoint,
    watch: &str,
) -> (Observation, Option<Proof>) {
    let mut obs = observe(endpoint).await;
    let e = &obs.endpoint;
    let app = match manager
        .registered(
            &e.target_host,
            e.target_port,
            e.app_id.as_deref().zip(e.generation),
        )
        .await
    {
        Ok(None) => return (obs, None),
        Ok(Some(app)) => app,
        Err(_) => {
            obs.verified = Some(false);
            return (obs, None);
        }
    };
    obs.registration = Some(app.registration.clone());
    obs.verified = Some(false);
    for (ip, state) in [("127.0.0.1", obs.ipv4), ("::1", obs.ipv6)] {
        if state != Some(State::Running) {
            continue;
        }
        let address = SocketAddr::new(ip.parse().unwrap(), e.target_port);
        if matches!(
            timeout(Duration::from_secs(1), app.connect(&e.target_host, address)).await,
            Ok(Ok(_))
        ) {
            let proof = Proof {
                host: e.target_host.clone(),
                address,
                watch_id: watch.to_owned(),
                app_id: e.app_id.clone(),
                generation: e.generation,
                registration: app.registration,
                at: std::time::Instant::now(),
            };
            obs.verified = Some(true);
            return (obs, Some(proof));
        }
    }
    (obs, None)
}

async fn run(manager: ProxyManager, watch: Watch, sender: TransportSender) {
    let mut timer = interval(INTERVAL);
    timer.set_missed_tick_behavior(MissedTickBehavior::Skip);
    let mut sequence: u64 = 0;
    let mut previous = Vec::new();
    for round in 0.. {
        tokio::select! {_=timer.tick()=>{},_=manager.rejected.changed.notified()=>{}}
        let results: Vec<_> = stream::iter(watch.endpoints.clone())
            .map(|e| verify(&manager, e, &watch.watch_id))
            .buffered(8)
            .collect()
            .await;
        let (observed, proofs): (Vec<_>, Vec<_>) = results
            .into_iter()
            .map(|(mut obs, proof)| {
                if obs
                    .endpoint
                    .app_id
                    .as_deref()
                    .zip(obs.endpoint.generation)
                    .is_some_and(|(app, generation)| manager.rejected.contains(app, generation))
                {
                    obs.registration = None;
                    obs.verified = Some(false);
                    (obs, None)
                } else {
                    (obs, proof)
                }
            })
            .unzip();
        manager
            .proofs
            .send_replace(proofs.into_iter().flatten().collect());
        let snapshot = round % 6 == 0;
        let changes: Vec<_> = observed
            .iter()
            .enumerate()
            .filter_map(|(i, item)| (snapshot || previous.get(i) != Some(item)).then_some(item))
            .collect();
        if changes.is_empty() {
            continue;
        }
        sequence += 1;
        let frame = json!({"type":"listener_status", "proto":PROTO_VERSION,
            "id":new_message_id(), "ts":now_millis(), "ext":{},
            "watch_id":watch.watch_id, "sequence":sequence, "snapshot":snapshot, "listeners":changes});
        if send_transport_frame(&sender, frame).is_err() {
            break;
        }
        previous = observed;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::{io::AsyncReadExt, net::TcpListener, sync::mpsc};

    #[tokio::test]
    async fn watcher_uses_exact_loopback_family_and_sends_no_data() {
        for host in ["127.0.0.1", "::1"] {
            let server = TcpListener::bind((host, 0)).await.unwrap();
            let port = server.local_addr().unwrap().port();
            let endpoint = Endpoint {
                target_host: host.into(),
                target_port: port,
                app_id: None,
                generation: None,
            };
            assert_eq!(observe(endpoint.clone()).await.state, State::Running);
            let (mut connection, _) = server.accept().await.unwrap();
            assert_eq!(connection.read(&mut [0]).await.unwrap(), 0);
            drop(server);
            assert_eq!(observe(endpoint).await.state, State::Stopped);
        }
    }

    #[tokio::test]
    async fn replace_and_cancel_only_bounded_loopback_watches() {
        let manager = ProxyManager::default();
        let (tx, mut rx) = mpsc::unbounded_channel();
        let sender = TransportSender::grpc(tx);
        let endpoint = json!({"target_host":"127.0.0.1","target_port":8080});
        let frame =
            |entries: serde_json::Value| json!({"watch_id":"w", "endpoints":entries}).to_string();
        for invalid in [
            json!([{"target_host":"example.invalid","target_port":8080}]),
            json!([endpoint, endpoint]),
            json!(vec![endpoint.clone(); 33]),
        ] {
            assert!(manager
                .watch_listeners(&frame(invalid), sender.clone())
                .await
                .is_err());
        }
        let server = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let entries =
            json!([{"target_host":"127.0.0.1","target_port":server.local_addr().unwrap().port()}]);
        manager
            .watch_listeners(&frame(entries), sender.clone())
            .await
            .unwrap();
        let message = timeout(Duration::from_secs(2), rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(message["listeners"][0]["state"], "running");
        assert_eq!(message["sequence"], 1);
        assert_eq!(message["snapshot"], true);
        manager
            .watch_listeners(&frame(json!([])), sender)
            .await
            .unwrap();
        assert!(manager.listener_task.lock().await.is_none());
    }
}

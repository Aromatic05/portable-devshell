use std::io::{BufRead, BufReader};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;
use ureq::Agent;
use serde::{Deserialize, Serialize};

use crate::daemon::log::append_log;

use super::bridge::ReverseBridge;
use super::websocket::{
    DirectUpgradeChannel, DirectUpgradeController, MigrationController, PromotedSession,
};
use super::{ReverseConnector, reverse_endpoint};

impl ReverseConnector {
    pub(super) fn run_sse(
        &self,
        client: &Agent,
        generation: u64,
        upgrade: DirectUpgradeChannel<'_>,
        migration: &mut MigrationController,
    ) -> Result<Option<PromotedSession>, String> {
        let session_started = Instant::now();
        let endpoint = reverse_endpoint(&self.config.controller_url, "/reverse/v1/events", false)?;
        let response = client
            .get(endpoint.as_str())
            .header(
                "authorization",
                format!("Bearer {}", self.config.device_token),
            )
            .header("x-devshell-instance", self.instance.as_str())
            .header("x-devshell-generation", generation.to_string())
            .header("cache-control", "no-cache")
            .call()
            .map_err(|error| format!("failed to connect reverse SSE: {error}"))?;
        if !response.status().is_success() {
            return Err(format!("reverse SSE rejected: HTTP status {}", response.status()));
        }
        // HTTP accepted the active event stream; Ready is a separate event.
        let _ = super::state::write_connection(
            &self.paths, generation, "connecting", Some("sse"), None,
        );

        let abandoned = self.bridge.prepare()?;
        if abandoned > 0 {
            let _ = append_log(
                &self.paths,
                &format!(
                    "reverse discarded {abandoned} stale Frame(s) on SSE fallback; prior RPC result is uncertain"
                ),
            );
        }
        append_log(
            &self.paths,
            &format!("reverse connection established transport=sse generation={generation}"),
        )?;

        let upload_error = Arc::new(Mutex::new(None));
        let uploader = SseUploader::spawn(
            self.clone(),
            client.clone(),
            generation,
            Arc::clone(&upload_error),
        );
        let mut event_name = String::new();
        let mut data = String::new();
        let reader = BufReader::new(response.into_body().into_reader());
        let mut controller = DirectUpgradeController::new(upgrade, true, generation);

        for line in reader.lines() {
            migration.tick(self);
            if let Some(migrated) = migration.try_take_promoted() {
                return Ok(Some(PromotedSession::Migrated(migrated)));
            }
            if let Some(promoted) = controller.try_take_promoted() {
                return Ok(Some(PromotedSession::Direct(promoted)));
            }
            let can_post_diag = controller.accepts_diag();
            controller.drain_diagnostics(&self.paths, generation, |summary| {
                if can_post_diag {
                    self.spawn_post_diagnostics(client.clone(), generation, summary.clone());
                }
            });
            controller.tick(self, None, session_started, &self.bridge);
            if self.bridge.is_stopping() {
                return Ok(None);
            }
            if self.reconnect_requested.swap(false, Ordering::SeqCst) {
                return Err("reverse reconnect requested".to_string());
            }
            if let Some(error) = take_upload_error(&upload_error)? {
                return Err(error);
            }
            let line = line.map_err(|error| format!("failed to read reverse SSE: {error}"))?;
            if line.is_empty() {
                if event_name == "ready" {
                    let endpoint = super::state::sanitize_endpoint(&self.config.controller_url);
                    if let Err(error) = super::state::write_connection_details(
                        &self.paths,
                        generation,
                        "connected",
                        Some("sse"),
                        Some("relay"),
                        None,
                        Some(&endpoint),
                        None,
                        None,
                    ) {
                        let _ = append_log(
                            &self.paths,
                            &format!("reverse SSE ready state persistence skipped: {error}"),
                        );
                    }
                }
                if event_name == "state" && self.accept_control_state(generation, "sse", &data)? {
                    return Ok(None);
                }
                if event_name == "ctrl"
                    && !data.is_empty()
                    && !migration.handle_control_frame(self, &data)
                {
                    controller.handle_control_frame(
                        self,
                        &data,
                        None,
                        session_started,
                        &self.bridge,
                    );
                }
                if event_name == "frame" && !data.is_empty() {
                    forward_frame(&self.bridge, &data)?;
                }
                event_name.clear();
                data.clear();
                continue;
            }
            if line.starts_with(':') {
                continue;
            }
            if let Some(value) = line.strip_prefix("event:") {
                event_name = value.trim().to_string();
            } else if let Some(value) = line.strip_prefix("data:") {
                if !data.is_empty() {
                    data.push('\n');
                }
                data.push_str(value.trim());
            }
        }

        drop(uploader);
        let can_post_diag = controller.accepts_diag();
        controller.drain_diagnostics(&self.paths, generation, |summary| {
            if can_post_diag {
                self.spawn_post_diagnostics(client.clone(), generation, summary.clone());
            }
        });
        if let Some(migrated) = migration.try_take_promoted() {
            return Ok(Some(PromotedSession::Migrated(migrated)));
        }
        if let Some(promoted) = controller.try_take_promoted() {
            return Ok(Some(PromotedSession::Direct(promoted)));
        }
        if let Some(error) = take_upload_error(&upload_error)? {
            return Err(error);
        }
        Err("reverse SSE stream ended".to_string())
    }

    pub(super) fn post_upstream(
        &self,
        client: &Agent,
        generation: u64,
        seq: u64,
        frame: &[u8],
    ) -> Result<(), String> {
        let endpoint = reverse_endpoint(&self.config.controller_url, "/reverse/v1/frames", false)?;
        let body = UpstreamBatch {
            generation,
            frames: vec![UpstreamFrame {
                seq,
                frame: BASE64.encode(frame),
            }],
        };
        let mut response = client
            .post(endpoint.as_str())
            .config()
            .timeout_global(Some(Duration::from_secs(30)))
            .build()
            .header(
                "authorization",
                format!("Bearer {}", self.config.device_token),
            )
            .header("x-devshell-instance", self.instance.as_str())
            .header("x-devshell-generation", generation.to_string())
            .send_json(&body)
            .map_err(|error| format!("failed to upload reverse frame: {error}"))?;
        if !response.status().is_success() {
            return Err(format!(
                "reverse frame upload rejected: HTTP status {}",
                response.status()
            ));
        }
        let response = response
            .body_mut()
            .read_json::<UpstreamAck>()
            .map_err(|error| format!("invalid reverse frame acknowledgement: {error}"))?;
        if response.generation != generation || response.accepted_through < seq {
            return Err(
                "reverse frame acknowledgement did not accept the uploaded frame".to_string(),
            );
        }
        Ok(())
    }

    fn spawn_post_diagnostics(
        &self,
        client: Agent,
        generation: u64,
        summary: super::state::DirectProbeSummary,
    ) {
        let connector = self.clone();
        thread::spawn(move || {
            let Ok(endpoint) =
                reverse_endpoint(&connector.config.controller_url, "/reverse/v1/diagnostics", false)
            else {
                return;
            };
            let _ = client
                .post(endpoint.as_str())
                .config()
                .timeout_global(Some(Duration::from_secs(5)))
                .build()
                .header(
                    "authorization",
                    format!("Bearer {}", connector.config.device_token),
                )
                .header("x-devshell-instance", connector.instance.as_str())
                .header("x-devshell-generation", generation.to_string())
                .send_json(&summary);
        });
    }
}

struct SseUploader {
    handle: Option<thread::JoinHandle<()>>,
    running: Arc<AtomicBool>,
}

impl SseUploader {
    fn spawn(
        connector: ReverseConnector,
        client: Agent,
        generation: u64,
        upload_error: Arc<Mutex<Option<String>>>,
    ) -> Self {
        let running = Arc::new(AtomicBool::new(true));
        let bridge = Arc::clone(&connector.bridge);
        let thread_running = Arc::clone(&running);
        let thread_bridge = Arc::clone(&bridge);
        let handle = thread::spawn(move || {
            let mut upstream_seq = 0_u64;
            while thread_running.load(Ordering::SeqCst) && !connector.bridge.is_stopping() {
                let response = match thread_bridge.wait_pop_outbound(Duration::from_millis(100)) {
                    Ok(response) => response,
                    Err(error) => {
                        set_upload_error(&upload_error, error);
                        return;
                    }
                };
                let Some(response) = response else {
                    continue;
                };
                let frame = response.clone();
                upstream_seq = upstream_seq.saturating_add(1);
                if let Err(error) =
                    connector.post_upstream(&client, generation, upstream_seq, &frame)
                {
                    let _ = thread_bridge.requeue_front(response);
                    set_upload_error(&upload_error, error);
                    return;
                }
            }
        });
        Self {
            handle: Some(handle),
            running,
        }
    }
}

impl Drop for SseUploader {
    fn drop(&mut self) {
        self.running.store(false, Ordering::SeqCst);
        if let Some(handle) = self.handle.take() {
            let _ = handle.join();
        }
    }
}

fn set_upload_error(upload_error: &Mutex<Option<String>>, error: String) {
    if let Ok(mut current) = upload_error.lock() {
        *current = Some(error);
    }
}

fn take_upload_error(upload_error: &Mutex<Option<String>>) -> Result<Option<String>, String> {
    Ok(upload_error
        .lock()
        .map_err(|_| "reverse upload error lock poisoned".to_string())?
        .take())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct UpstreamBatch {
    generation: u64,
    frames: Vec<UpstreamFrame>,
}

#[derive(Serialize)]
struct UpstreamFrame {
    seq: u64,
    frame: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpstreamAck {
    accepted_through: u64,
    generation: u64,
}

fn forward_frame(bridge: &ReverseBridge, data: &str) -> Result<(), String> {
    let frame = BASE64
        .decode(data.as_bytes())
        .map_err(|error| format!("invalid reverse SSE frame: {error}"))?;
    // The uploader owns outbound frames. Acquiring its lock here can block
    // downstream events, including Ready, while it waits for another reply.
    bridge.write_inbound(&frame)
}

#[cfg(all(test, unix))]
mod tests {
    use super::{BASE64, Engine, ReverseBridge, forward_frame};
    use crate::instance::{InstanceName, build_config};
    use crate::transport::endpoint::channel::LocalIpcListener;
    use crate::transport::frame::{Frame, encode_frame};
    use crate::transport::reverse::tests::test_router;
    use std::io::Read;
    use std::sync::{Arc, mpsc};
    use std::thread;
    use std::time::Duration;

    #[test]
    fn inbound_sse_frame_does_not_wait_for_an_idle_uploader() {
        let root = crate::testing::temp_dir();
        let endpoint = root.path().join("bridge.sock");
        let listener = LocalIpcListener::bind(&endpoint).unwrap();
        let config = build_config(&InstanceName::parse("sse-inbound").unwrap()).unwrap();
        let bridge = Arc::new(ReverseBridge::new(endpoint, test_router(root.path(), config)));
        bridge.prepare().unwrap();
        let mut worker = listener.accept().unwrap();
        let timeout = Duration::from_secs(2);
        worker.set_request_timeout(timeout).unwrap();
        let (forwarded, completion) = mpsc::channel();
        let frame = encode_frame(&Frame::Open {
            stream_id: 1,
            receive_window: 64 * 1024,
            service: "rpc".into(),
            metadata: Vec::new(),
        })
        .unwrap();
        let encoded = BASE64.encode(&frame);
        let (task, result) = bridge.with_outbound_blocked(|| {
            let bridge = Arc::clone(&bridge);
            let task = thread::spawn(move || {
                forwarded
                    .send(forward_frame(&bridge, &encoded))
                    .unwrap();
            });
            // The uploader holds the outbound receiver while waiting for IPC.
            // An inbound SSE frame must reach IPC and return to the event loop
            // even if this output receiver cannot be acquired at all.
            let mut received = vec![0; frame.len()];
            worker.read_exact(&mut received).unwrap();
            assert_eq!(received, frame);
            (task, completion.recv_timeout(timeout))
        });
        task.join().unwrap();
        result
            .expect("outbound wait blocked the downstream SSE event loop")
            .unwrap();
    }
}

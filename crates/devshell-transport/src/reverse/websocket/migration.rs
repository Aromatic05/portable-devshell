use std::collections::HashSet;
use std::net::TcpStream;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, mpsc};
use std::thread;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tungstenite::stream::MaybeTlsStream;
use tungstenite::{Error as WebSocketError, Message, WebSocket};
use url::Url;

use devshell_worker_core::log::append_log;

use super::{
    DIRECT_CANDIDATE_READY_TIMEOUT, ResetAtomicBoolOnDrop, WSS_ATTEMPT_TIMEOUT, WssProtocol,
    WssTarget,
};
use crate::reverse::bridge::ReverseBridge;
use crate::reverse::{ReverseConnector, reverse_endpoint};

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(in crate::reverse) struct MigrateDirective {
    controller_url: String,
    migration_id: String,
    #[serde(default)]
    spki_sha256: Option<String>,
    #[allow(dead_code)]
    version: u32,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MigrateCancelDirective {
    migration_id: String,
    #[allow(dead_code)]
    version: u32,
}

pub(in crate::reverse) struct PromotedMigratedWss {
    pub(in crate::reverse) bridge: Arc<ReverseBridge>,
    pub(in crate::reverse) controller_url: String,
    pub(in crate::reverse) generation: u64,
    pub(in crate::reverse) migration_id: String,
    pub(in crate::reverse) spki_sha256: Option<String>,
    pub(in crate::reverse) protocol: WssProtocol,
    pub(in crate::reverse) sent_through: u64,
    pub(in crate::reverse) socket: WebSocket<MaybeTlsStream<TcpStream>>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(in crate::reverse) enum MigrationCommitOutcome {
    Committed,
    Rejected,
    Unreachable,
}

/// Connector-owned single-flight migration controller shared across WSS and SSE
/// sessions. Owns the receiver for the lifetime of ReverseConnector::run() so
/// migrated connections are never orphaned across old-session teardown, and
/// defers config persistence + ACK commit to the main loop.
pub(in crate::reverse) struct MigrationController {
    tx: mpsc::Sender<PromotedMigratedWss>,
    rx: mpsc::Receiver<PromotedMigratedWss>,
    in_flight: Arc<AtomicBool>,
    running_id: Option<String>,
    active_target_id: Option<String>,
    active_cancel: Option<Arc<AtomicBool>>,
    pending: Option<MigrateDirective>,
    cancelled_ids: HashSet<String>,
}

impl MigrationController {
    pub(in crate::reverse) fn new() -> Self {
        let (tx, rx) = mpsc::channel();
        Self {
            tx,
            rx,
            in_flight: Arc::new(AtomicBool::new(false)),
            running_id: None,
            active_target_id: None,
            active_cancel: None,
            pending: None,
            cancelled_ids: HashSet::new(),
        }
    }

    pub(in crate::reverse) fn is_authorized(&self, migration_id: &str) -> bool {
        self.active_target_id.as_deref() == Some(migration_id)
            && !self.cancelled_ids.contains(migration_id)
    }

    pub(in crate::reverse) fn mark_committed(&mut self, migration_id: &str) {
        if self.active_target_id.as_deref() == Some(migration_id) {
            self.active_target_id = None;
        }
        if self.running_id.as_deref() == Some(migration_id) {
            self.running_id = None;
            self.active_cancel = None;
        }
    }

    pub(in crate::reverse) fn try_take_promoted(&self) -> Option<PromotedMigratedWss> {
        self.rx.try_recv().ok()
    }

    pub(in crate::reverse) fn wait_for_promoted(
        &self,
        bridge: &ReverseBridge,
    ) -> Option<PromotedMigratedWss> {
        if let Ok(migrated) = self.rx.try_recv() {
            return Some(migrated);
        }
        // Bound by WSS_ATTEMPT_TIMEOUT (15s) + DIRECT_CANDIDATE_READY_TIMEOUT (20s) + margin.
        let deadline = Instant::now() + WSS_ATTEMPT_TIMEOUT + DIRECT_CANDIDATE_READY_TIMEOUT + Duration::from_secs(5);
        while self.in_flight.load(Ordering::SeqCst)
            && !bridge.is_stopping()
            && Instant::now() < deadline
        {
            match self.rx.recv_timeout(Duration::from_millis(50)) {
                Ok(migrated) => return Some(migrated),
                Err(mpsc::RecvTimeoutError::Timeout) => {}
                Err(mpsc::RecvTimeoutError::Disconnected) => break,
            }
        }
        self.rx.try_recv().ok()
    }

    /// Handles `migrate` and `migrateCancel` control frames. Returns true if consumed.
    pub(in crate::reverse) fn handle_control_frame(
        &mut self,
        connector: &ReverseConnector,
        data: &str,
    ) -> bool {
        if let Some(cancel) = parse_migrate_cancel_control(data) {
            if self.cancelled_ids.len() >= 64 {
                self.cancelled_ids.clear();
            }
            self.cancelled_ids.insert(cancel.migration_id.clone());
            if self.active_target_id.as_deref() == Some(cancel.migration_id.as_str()) {
                self.active_target_id = None;
            }
            if self.running_id.as_deref() == Some(cancel.migration_id.as_str())
                && let Some(flag) = self.active_cancel.as_ref()
            {
                flag.store(true, Ordering::SeqCst);
            }
            if self
                .pending
                .as_ref()
                .is_some_and(|pending| pending.migration_id == cancel.migration_id)
            {
                self.pending = None;
            }
            let _ = append_log(
                &connector.paths,
                &format!("reverse endpoint migration cancelled id={}", cancel.migration_id),
            );
            return true;
        }
        if let Some(directive) = parse_migrate_control(data) {
            if self.cancelled_ids.contains(&directive.migration_id) {
                return true;
            }
            // Supersede any previously active or running migration so cancelling
            // the newer directive can never resurrect an older in-flight migration.
            if let Some(prev_target) = self.active_target_id.take()
                && prev_target != directive.migration_id
            {
                if self.cancelled_ids.len() >= 64 {
                    self.cancelled_ids.clear();
                }
                self.cancelled_ids.insert(prev_target);
            }
            if let Some(prev_running) = self.running_id.as_deref()
                && prev_running != directive.migration_id
            {
                self.cancelled_ids.insert(prev_running.to_string());
                if let Some(flag) = self.active_cancel.as_ref() {
                    flag.store(true, Ordering::SeqCst);
                }
            }
            self.active_target_id = Some(directive.migration_id.clone());
            self.pending = Some(directive);
            self.tick(connector);
            return true;
        }
        false
    }

    pub(in crate::reverse) fn tick(&mut self, connector: &ReverseConnector) {
        if self.in_flight.load(Ordering::SeqCst) {
            return;
        }
        self.running_id = None;
        self.active_cancel = None;
        let Some(directive) = self.pending.take() else {
            return;
        };
        if !self.is_authorized(&directive.migration_id) {
            return;
        }
        let cancel_flag = Arc::new(AtomicBool::new(false));
        self.running_id = Some(directive.migration_id.clone());
        self.active_cancel = Some(Arc::clone(&cancel_flag));
        connector.spawn_endpoint_migration(
            directive,
            self.tx.clone(),
            Arc::clone(&self.in_flight),
            cancel_flag,
        );
    }
}

impl ReverseConnector {
    pub(super) fn spawn_endpoint_migration(
        &self,
        directive: MigrateDirective,
        migration_tx: mpsc::Sender<PromotedMigratedWss>,
        migration_in_flight: Arc<AtomicBool>,
        cancel_flag: Arc<AtomicBool>,
    ) {
        let target_url = directive.controller_url.trim().trim_end_matches('/').to_string();
        let current_url = self
            .config
            .controller_url
            .trim()
            .trim_end_matches('/')
            .to_string();
        if target_url == current_url && directive.spki_sha256 == self.config.spki_sha256 {
            self.post_migration_ack(&directive.migration_id, true, None);
            return;
        }
        if let Err(error) = validate_migration_url(&target_url) {
            let _ = append_log(
                &self.paths,
                &format!(
                    "reverse endpoint migration rejected id={}: {error}",
                    directive.migration_id
                ),
            );
            self.post_migration_ack(&directive.migration_id, false, Some(&error));
            return;
        }
        if migration_in_flight.swap(true, Ordering::SeqCst) {
            return;
        }
        let connector = self.clone();
        thread::spawn(move || {
            let _reset = ResetAtomicBoolOnDrop(Arc::clone(&migration_in_flight));
            if cancel_flag.load(Ordering::SeqCst) {
                return;
            }
            let Ok(candidate_gen) = connector.allocate_generation() else {
                connector.post_migration_ack(
                    &directive.migration_id,
                    false,
                    Some("failed to allocate generation"),
                );
                return;
            };
            let candidate_bridge = connector.new_bridge();
            let connect_result = connector.connect_wss_with_bridge(
                &candidate_bridge,
                candidate_gen,
                WssTarget::Controller {
                    controller_url: &target_url,
                    spki_sha256: directive.spki_sha256.as_deref(),
                },
            );
            let (mut socket, protocol) = match connect_result {
                Ok(pair) => pair,
                Err(error) => {
                    let _ = append_log(
                        &connector.paths,
                        &format!(
                            "reverse endpoint migration connect failed id={} url={}: {error}",
                            directive.migration_id,
                            crate::reverse::state::sanitize_endpoint(&target_url),
                        ),
                    );
                    connector.post_migration_ack(&directive.migration_id, false, Some(&error));
                    candidate_bridge.close();
                    return;
                }
            };
            let acknowledged = protocol.acknowledged();
            let mut sent_through = 0_u64;
            let deadline = Instant::now() + DIRECT_CANDIDATE_READY_TIMEOUT;
            while !candidate_bridge.is_stopping()
                && !cancel_flag.load(Ordering::SeqCst)
                && Instant::now() < deadline
            {
                if connector
                    .flush_wss_responses_with_bridge(
                        &candidate_bridge,
                        &mut socket,
                        acknowledged,
                        &mut sent_through,
                    )
                    .is_err()
                {
                    break;
                }
                match socket.read() {
                    Ok(Message::Binary(frame)) => {
                        if let Ok(Some(response)) = candidate_bridge.accept_inbound(&frame) {
                            let _ = candidate_bridge.requeue_front(response);
                        }
                    }
                    Ok(Message::Ping(payload)) => {
                        let _ = connector.send_wss_with_bridge(
                            &candidate_bridge,
                            &mut socket,
                            Message::Pong(payload),
                        );
                    }
                    Ok(Message::Text(text)) if acknowledged => {
                        if text.as_str() == "DSR2:ready" {
                            if cancel_flag.load(Ordering::SeqCst) {
                                candidate_bridge.close();
                                let _ = socket.close(None);
                                return;
                            }
                            // Defer config persistence and ACK commit to the main loop
                            // (owner of ReverseConnector) so disk, memory, and Control ACK
                            // can never diverge if handoff is cancelled or rejected.
                            let send_result = migration_tx.send(PromotedMigratedWss {
                                bridge: candidate_bridge,
                                controller_url: target_url,
                                generation: candidate_gen,
                                migration_id: directive.migration_id,
                                spki_sha256: directive.spki_sha256,
                                protocol,
                                sent_through,
                                socket,
                            });
                            if let Err(mpsc::SendError(mut orphaned)) = send_result {
                                orphaned.bridge.close();
                                let _ = orphaned.socket.close(None);
                            }
                            return;
                        } else if text.starts_with("DSR2:state:") || text.starts_with("DSR2:ctrl:")
                        {
                        } else if connector
                            .accept_wss_ack_with_bridge(
                                &candidate_bridge,
                                text.as_str(),
                                sent_through,
                            )
                            .is_err()
                        {
                            break;
                        }
                    }
                    Ok(Message::Close(_)) | Err(WebSocketError::ConnectionClosed) => break,
                    Err(WebSocketError::Io(error))
                        if matches!(
                            error.kind(),
                            std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                        ) => {}
                    Ok(_) => {}
                    Err(_) => break,
                }
            }
            let reason = "migrated Control endpoint did not reach DSR2:ready in time";
            if cancel_flag.load(Ordering::SeqCst) {
                candidate_bridge.close();
                let _ = socket.close(None);
                return;
            }
            let _ = append_log(
                &connector.paths,
                &format!(
                    "reverse endpoint migration failed id={}: {reason}",
                    directive.migration_id
                ),
            );
            connector.post_migration_ack(&directive.migration_id, false, Some(reason));
            candidate_bridge.close();
            let _ = socket.close(None);
        });
    }

    pub(in crate::reverse) fn persist_migrated_controller(
        &self,
        new_controller_url: &str,
        new_spki_sha256: Option<&str>,
        migration_id: &str,
    ) -> Result<(), String> {
        let _lock = devshell_worker_core::instance::InstanceLock::acquire(&self.paths)?;
        let mut config = devshell_worker_core::instance::read_config(&self.paths, &self.instance)?;
        let Some(ref mut reverse) = config.reverse else {
            return Err("instance has no reverse configuration".to_string());
        };
        if reverse.device_token != self.config.device_token
            || reverse.controller_url != self.config.controller_url
            || reverse.spki_sha256 != self.config.spki_sha256
        {
            return Err(
                "local Reverse identity or controller trust settings changed during migration".to_string(),
            );
        }
        let receipt = devshell_worker_core::instance::config::MigrationReceipt {
            controller_url: reverse.controller_url.clone(),
            spki_sha256: reverse.spki_sha256.clone(),
            migration_id: migration_id.to_string(),
        };
        if !reverse.pending_migration_receipts.contains(&receipt) {
            reverse.pending_migration_receipts.push(receipt);
        }
        reverse.controller_url = new_controller_url.to_string();
        reverse.spki_sha256 = new_spki_sha256.map(str::to_owned);
        devshell_worker_core::instance::write_config(&self.paths, &config)
    }

    /// Retry durable success receipts even if the migrated connection remains
    /// healthy indefinitely. This thread is scoped to the existing daemon.
    pub(in crate::reverse) fn spawn_migration_receipt_delivery(&self) {
        let connector = self.clone();
        thread::spawn(move || {
            while !connector.bridge.is_stopping() {
                connector.deliver_persisted_migration_receipts();
                for _ in 0..50 {
                    if connector.bridge.is_stopping() {
                        return;
                    }
                    thread::sleep(Duration::from_millis(100));
                }
            }
        });
    }

    fn deliver_persisted_migration_receipts(&self) {
        let Ok(config) = devshell_worker_core::instance::read_config(&self.paths, &self.instance) else {
            return;
        };
        let Some(reverse) = config.reverse else {
            return;
        };
        if reverse.device_token != self.config.device_token {
            return;
        }
        for receipt in reverse.pending_migration_receipts {
            if self.bridge.is_stopping() {
                return;
            }
            // The persisted current address is another entrance of the same
            // Control. Prefer it so retiring the old entrance cannot strand
            // successful receipts. The old address is only a fallback.
            let mut ack = PendingMigrationAck {
                controller_url: reverse.controller_url.clone(),
                spki_sha256: reverse.spki_sha256.clone(),
                migration_id: receipt.migration_id.clone(),
                ok: true,
                error: None,
            };
            if !self.deliver_migration_ack_with_retry(&ack) {
                if ack.controller_url == receipt.controller_url {
                    continue;
                }
                ack.controller_url = receipt.controller_url.clone();
                ack.spki_sha256 = receipt.spki_sha256.clone();
                if !self.deliver_migration_ack_with_retry(&ack) {
                    continue;
                }
            }
            let Ok(_lock) = devshell_worker_core::instance::InstanceLock::acquire(&self.paths) else {
                continue;
            };
            let Ok(mut config) = devshell_worker_core::instance::read_config(&self.paths, &self.instance) else {
                continue;
            };
            let Some(ref mut current) = config.reverse else {
                continue;
            };
            if current.device_token != self.config.device_token {
                return;
            }
            current
                .pending_migration_receipts
                .retain(|entry| entry != &receipt);
            let _ = devshell_worker_core::instance::write_config(&self.paths, &config);
        }
    }

    pub(in crate::reverse) fn post_migration_ack(
        &self,
        migration_id: &str,
        ok: bool,
        error: Option<&str>,
    ) {
        let connector = self.clone();
        let ack = PendingMigrationAck {
            controller_url: self.config.controller_url.clone(),
            spki_sha256: self.config.spki_sha256.clone(),
            migration_id: migration_id.to_string(),
            ok,
            error: error.map(ToString::to_string),
        };
        // Persist atomically to the multi-entry ACK queue BEFORE attempting
        // delivery so a crash or concurrent migration never loses an ACK.
        let entry_path = persist_pending_migration_ack_entry(&self.paths.state_dir, &ack);
        thread::spawn(move || {
            if connector.deliver_migration_ack_with_retry(&ack)
                && let Some(path) = entry_path
            {
                let _ = std::fs::remove_file(path);
            }
        });
    }

    pub(in crate::reverse) fn commit_migration_on_control(
        &self,
        migration_id: &str,
    ) -> MigrationCommitOutcome {
        let Ok(client) = self.build_controller_http_client() else {
            return MigrationCommitOutcome::Unreachable;
        };
        let Ok(endpoint) = reverse_endpoint(
            &self.config.controller_url,
            "/reverse/v1/migration-commit",
            false,
        ) else {
            return MigrationCommitOutcome::Unreachable;
        };
        let body = serde_json::json!({ "migrationId": migration_id });
        for delay_ms in [0_u64, 250] {
            if delay_ms > 0 {
                thread::sleep(Duration::from_millis(delay_ms));
            }
            match client
                .post(endpoint.as_str())
                .config()
                .timeout_global(Some(Duration::from_secs(5)))
                .build()
                .header(
                    "authorization",
                    format!("Bearer {}", self.config.device_token),
                )
                .header("x-devshell-instance", self.instance.as_str())
                .header(
                    "x-devshell-generation",
                    crate::reverse::state::generation(&self.paths).to_string(),
                )
                .send_json(&body)
            {
                Ok(resp) if resp.status().is_success() => {
                    return MigrationCommitOutcome::Committed;
                }
                Ok(resp) if resp.status().as_u16() == 409 => {
                    return MigrationCommitOutcome::Rejected;
                }
                Ok(resp) if resp.status().as_u16() == 404 => {
                    // Older Control without /migration-commit; fall back to ACK queue.
                    return MigrationCommitOutcome::Unreachable;
                }
                _ => {}
            }
        }
        MigrationCommitOutcome::Unreachable
    }

    pub(in crate::reverse) fn flush_pending_migration_ack(&self) {
        let dir = self.paths.state_dir.join("migration-acks");
        let Ok(entries) = std::fs::read_dir(&dir) else {
            return;
        };
        let mut pending: Vec<(std::path::PathBuf, PendingMigrationAck)> = Vec::new();
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) != Some("json") {
                continue;
            }
            match std::fs::read_to_string(&path)
                .ok()
                .and_then(|raw| serde_json::from_str::<PendingMigrationAck>(&raw).ok())
            {
                Some(ack) => pending.push((path, ack)),
                None => {
                    let _ = std::fs::remove_file(&path);
                }
            }
        }
        if pending.is_empty() {
            return;
        }
        let connector = self.clone();
        thread::spawn(move || {
            for (path, ack) in pending {
                if connector.deliver_migration_ack_with_retry(&ack) {
                    let _ = std::fs::remove_file(&path);
                }
            }
        });
    }

    fn deliver_migration_ack_with_retry(&self, ack: &PendingMigrationAck) -> bool {
        let Ok(client) = crate::reverse::build_http_client(
            self.config.proxy_url.as_deref(),
            ack.spki_sha256.as_deref(),
        ) else {
            return false;
        };
        let Ok(endpoint) =
            reverse_endpoint(&ack.controller_url, "/reverse/v1/migration-ack", false)
        else {
            return true;
        };
        let body = serde_json::json!({
            "migrationId": ack.migration_id,
            "ok": ack.ok,
            "error": ack.error,
        });
        for delay_ms in [0_u64, 500, 2_000] {
            if delay_ms > 0 {
                thread::sleep(Duration::from_millis(delay_ms));
            }
            match client
                .post(endpoint.as_str())
                .config()
                .timeout_global(Some(Duration::from_secs(5)))
                .build()
                .header(
                    "authorization",
                    format!("Bearer {}", self.config.device_token),
                )
                .header("x-devshell-instance", self.instance.as_str())
                .header(
                    "x-devshell-generation",
                    crate::reverse::state::generation(&self.paths).to_string(),
                )
                .send_json(&body)
            {
                Ok(resp) if resp.status().is_success() => return true,
                Ok(resp) if resp.status().as_u16() == 404 || resp.status().as_u16() == 409 => {
                    // Terminal rejection (old Control no longer tracks this migration).
                    return true;
                }
                _ => {}
            }
        }
        let _ = append_log(
            &self.paths,
            &format!(
                "reverse migration ack delivery failed after retries id={}; saved for retry",
                ack.migration_id
            ),
        );
        false
    }
}

fn parse_migrate_control(data: &str) -> Option<MigrateDirective> {
    let value = serde_json::from_str::<serde_json::Value>(data).ok()?;
    if value.get("type").and_then(|v| v.as_str()) != Some("migrate") {
        return None;
    }
    serde_json::from_value::<MigrateDirective>(value).ok()
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct PendingMigrationAck {
    controller_url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    spki_sha256: Option<String>,
    migration_id: String,
    ok: bool,
    error: Option<String>,
}

static ACK_TMP_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

fn persist_pending_migration_ack_entry(
    state_dir: &std::path::Path,
    ack: &PendingMigrationAck,
) -> Option<std::path::PathBuf> {
    let dir = state_dir.join("migration-acks");
    std::fs::create_dir_all(&dir).ok()?;
    let safe_id: String = ack
        .migration_id
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' { c } else { '_' })
        .collect();
    let target = dir.join(format!("{safe_id}.json"));
    let seq = ACK_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let temp = dir.join(format!("{safe_id}.{}.{seq}.tmp", std::process::id()));
    let data = serde_json::to_vec(ack).ok()?;
    std::fs::write(&temp, data).ok()?;
    #[cfg(windows)]
    let _ = std::fs::remove_file(&target);
    std::fs::rename(&temp, &target).ok()?;
    Some(target)
}

fn parse_migrate_cancel_control(data: &str) -> Option<MigrateCancelDirective> {
    let value = serde_json::from_str::<serde_json::Value>(data).ok()?;
    if value.get("type").and_then(|v| v.as_str()) != Some("migrateCancel") {
        return None;
    }
    serde_json::from_value::<MigrateCancelDirective>(value).ok()
}

fn validate_migration_url(raw: &str) -> Result<(), String> {
    let parsed = Url::parse(raw).map_err(|error| format!("invalid migration URL: {error}"))?;
    let loopback = matches!(
        parsed.host_str(),
        Some("127.0.0.1" | "localhost" | "::1" | "[::1]")
    );
    if parsed.scheme() == "https" || (parsed.scheme() == "http" && loopback) {
        Ok(())
    } else {
        Err("migration URL must use https:// (or http:// for loopback)".to_string())
    }
}

#[cfg(test)]
mod migration_tests {
    use super::*;

    #[test]
    fn migration_controller_supersedes_and_cancels_cleanly() {
        let mut ctrl = MigrationController::new();
        // Simulate migration A currently in-flight.
        let cancel_a = Arc::new(AtomicBool::new(false));
        ctrl.in_flight.store(true, Ordering::SeqCst);
        ctrl.running_id = Some("mig-a".to_string());
        ctrl.active_target_id = Some("mig-a".to_string());
        ctrl.active_cancel = Some(Arc::clone(&cancel_a));
        assert!(ctrl.is_authorized("mig-a"));

        // Migration B arrives while A is in-flight: A is immediately superseded and cancelled.
        let mig_b = MigrateDirective {
            controller_url: "https://ctrl-b.example.test".to_string(),
            migration_id: "mig-b".to_string(),
            spki_sha256: None,
            version: 1,
        };
        // Simulate receiving migrate B through state transition logic.
        let prev_target = ctrl.active_target_id.take();
        assert_eq!(prev_target.as_deref(), Some("mig-a"));
        ctrl.cancelled_ids.insert("mig-a".to_string());
        cancel_a.store(true, Ordering::SeqCst);
        ctrl.active_target_id = Some(mig_b.migration_id.clone());
        ctrl.pending = Some(mig_b);

        assert!(cancel_a.load(Ordering::SeqCst));
        assert!(!ctrl.is_authorized("mig-a"));
        assert!(ctrl.is_authorized("mig-b"));

        // Cancelling B must NOT resurrect A.
        ctrl.cancelled_ids.insert("mig-b".to_string());
        if ctrl.active_target_id.as_deref() == Some("mig-b") {
            ctrl.active_target_id = None;
        }
        ctrl.pending = None;
        assert!(!ctrl.is_authorized("mig-a"));
        assert!(!ctrl.is_authorized("mig-b"));
    }

    #[test]
    fn validate_migration_url_accepts_https_and_loopback_only() {
        assert!(validate_migration_url("https://ctrl.example.test/devshell").is_ok());
        assert!(validate_migration_url("http://127.0.0.1:17890").is_ok());
        assert!(validate_migration_url("http://localhost:17890").is_ok());
        assert!(validate_migration_url("http://192.168.1.10:17890").is_err());
        assert!(validate_migration_url("ws://ctrl.example.test").is_err());
    }

    #[test]
    fn parse_migrate_and_cancel_control_frames() {
        let m = parse_migrate_control(
            r#"{"type":"migrate","version":1,"migrationId":"m1","controllerUrl":"https://new.example"}"#,
        )
        .unwrap();
        assert_eq!(m.migration_id, "m1");
        assert_eq!(m.controller_url, "https://new.example");
        assert!(parse_migrate_control(r#"{"type":"endpoints","version":1}"#).is_none());

        let c = parse_migrate_cancel_control(
            r#"{"type":"migrateCancel","version":1,"migrationId":"m1"}"#,
        )
        .unwrap();
        assert_eq!(c.migration_id, "m1");
    }

    #[test]
    fn pending_migration_ack_queue_persists_multiple_entries_atomically() {
        let temp = tempfile::tempdir().unwrap();
        let ack1 = PendingMigrationAck {
            controller_url: "https://old1.example.test".to_string(),
            spki_sha256: None,
            migration_id: "mig-1".to_string(),
            ok: true,
            error: None,
        };
        let ack2 = PendingMigrationAck {
            controller_url: "https://old2.example.test".to_string(),
            spki_sha256: Some("old-entrance-pin".to_string()),
            migration_id: "mig-2".to_string(),
            ok: false,
            error: Some("timeout".to_string()),
        };
        let path1 = persist_pending_migration_ack_entry(temp.path(), &ack1).unwrap();
        let path2 = persist_pending_migration_ack_entry(temp.path(), &ack2).unwrap();
        assert_ne!(path1, path2);
        assert!(path1.exists());
        assert!(path2.exists());

        // Removing ack1 leaves ack2 completely intact.
        std::fs::remove_file(&path1).unwrap();
        assert!(!path1.exists());
        let raw2 = std::fs::read_to_string(&path2).unwrap();
        let parsed2: PendingMigrationAck = serde_json::from_str(&raw2).unwrap();
        assert_eq!(parsed2.migration_id, "mig-2");
        assert_eq!(parsed2.spki_sha256, ack2.spki_sha256);
        assert!(!parsed2.ok);
    }
}

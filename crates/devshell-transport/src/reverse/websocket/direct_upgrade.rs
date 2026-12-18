use std::net::TcpStream;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, mpsc};
use std::thread;
use std::time::{Duration, Instant};

use tungstenite::stream::MaybeTlsStream;
use tungstenite::{Error as WebSocketError, Message, WebSocket};

use devshell_worker_core::log::append_log;

use super::{
    DIRECT_CANDIDATE_READY_TIMEOUT, IDLE_QUIET_WINDOW, IDLE_WAIT_MAX,
    INITIAL_IMMEDIATE_UPGRADE_WINDOW, ResetAtomicBoolOnDrop, WssProtocol, WssTarget,
};
use crate::reverse::bridge::ReverseBridge;
use crate::reverse::direct::{
    DirectEndpointsAnnouncement, DirectUpgradePolicy, probe_candidates,
};
use crate::reverse::state::DirectProbeSummary;
use crate::reverse::ReverseConnector;

pub(in crate::reverse) struct PromotedDirectWss {
    pub(in crate::reverse) accepts_diag: bool,
    pub(in crate::reverse) bridge: Arc<ReverseBridge>,
    pub(in crate::reverse) connected_at: Instant,
    pub(in crate::reverse) generation: u64,
    pub(in crate::reverse) probe_summary: DirectProbeSummary,
    pub(in crate::reverse) protocol: WssProtocol,
    pub(in crate::reverse) rtt: Duration,
    pub(in crate::reverse) scope: String,
    pub(in crate::reverse) sent_through: u64,
    pub(in crate::reverse) socket: WebSocket<MaybeTlsStream<TcpStream>>,
    pub(in crate::reverse) url: String,
}

pub(in crate::reverse) struct DirectUpgradeChannel<'a> {
    pub(in crate::reverse) tx: mpsc::Sender<PromotedDirectWss>,
    pub(in crate::reverse) rx: &'a mpsc::Receiver<PromotedDirectWss>,
    pub(in crate::reverse) in_flight: Arc<AtomicBool>,
}

/// Unified single-flight controller for Direct candidate lifecycle, cancellation,
/// and diagnostic reporting shared by both WSS and SSE relay sessions.
pub(in crate::reverse) struct DirectUpgradeController<'a> {
    upgrade: DirectUpgradeChannel<'a>,
    diag_tx: mpsc::Sender<DirectProbeSummary>,
    diag_rx: mpsc::Receiver<DirectProbeSummary>,
    active_cancel: Option<Arc<AtomicBool>>,
    cached: Option<(DirectEndpointsAnnouncement, Instant)>,
    pending_announcement: Option<(DirectEndpointsAnnouncement, bool)>,
    deferred_for_cooldown: bool,
    rtt_reeval_needed: Arc<AtomicBool>,
    accepts_diag: bool,
    is_sse: bool,
    relay_generation: u64,
}

impl<'a> DirectUpgradeController<'a> {
    pub(in crate::reverse) fn new(
        upgrade: DirectUpgradeChannel<'a>,
        is_sse: bool,
        relay_generation: u64,
    ) -> Self {
        let (diag_tx, diag_rx) = mpsc::channel();
        Self {
            upgrade,
            diag_tx,
            diag_rx,
            active_cancel: None,
            cached: None,
            pending_announcement: None,
            deferred_for_cooldown: false,
            rtt_reeval_needed: Arc::new(AtomicBool::new(false)),
            accepts_diag: false,
            is_sse,
            relay_generation,
        }
    }

    pub(in crate::reverse) fn accepts_diag(&self) -> bool {
        self.accepts_diag
    }

    pub(in crate::reverse) fn try_take_promoted(&mut self) -> Option<PromotedDirectWss> {
        let promoted = self.upgrade.rx.try_recv().ok()?;
        self.active_cancel = None;
        self.pending_announcement = None;
        Some(promoted)
    }

    pub(in crate::reverse) fn drain_diagnostics(
        &mut self,
        paths: &devshell_worker_core::instance::storage::InstancePaths,
        generation: u64,
        mut on_summary: impl FnMut(&DirectProbeSummary),
    ) {
        while let Ok(summary) = self.diag_rx.try_recv() {
            if let Err(error) =
                crate::reverse::state::update_probe_summary_for_generation(paths, generation, summary.clone())
            {
                let _ = append_log(
                    paths,
                    &format!("reverse probe state persistence skipped: {error}"),
                );
            }
            on_summary(&summary);
        }
    }

    pub(in crate::reverse) fn handle_control_frame(
        &mut self,
        connector: &ReverseConnector,
        data: &str,
        relay_rtt: Option<Duration>,
        session_started: Instant,
        relay_bridge: &Arc<ReverseBridge>,
    ) {
        let Some(announcement) = parse_endpoints_control(data) else {
            return;
        };
        self.accepts_diag = announcement.accepts_diag;
        let new_sig = candidate_signature(&announcement);
        let previous_sig = self.cached.as_ref().map(|(prev, _)| candidate_signature(prev));
        let candidates_changed = previous_sig.as_ref() != Some(&new_sig);
        let new_urls: Vec<String> = announcement
            .candidates
            .iter()
            .map(|candidate| candidate.url.clone())
            .collect();

        if announcement.candidates.is_empty() {
            if let Some(cancel) = self.active_cancel.as_ref() {
                cancel.store(true, Ordering::SeqCst);
            }
            self.cached = None;
            self.pending_announcement = None;
            self.deferred_for_cooldown = false;
            let _ = self.diag_tx.send(DirectProbeSummary {
                outcome: "skipped".to_string(),
                reason: Some("direct candidates cleared by Control".to_string()),
                relay_rtt_ms: relay_rtt.map(|d| d.as_millis().min(u64::MAX as u128) as u64),
                winner_endpoint: None,
                winner_rtt_ms: None,
                candidates: Vec::new(),
                updated_at_ms: crate::reverse::state::now_ms(),
            });
            return;
        }

        self.cached = Some((announcement.clone(), Instant::now()));
        self.rtt_reeval_needed.store(false, Ordering::SeqCst);
        if candidates_changed {
            // Cancel the previous attempt without losing its handle; the new
            // announcement stays queued until single-flight releases cleanly.
            if let Some(cancel) = self.active_cancel.as_ref() {
                cancel.store(true, Ordering::SeqCst);
            }
            if let Ok(mut policy) = connector.direct_policy.lock() {
                policy.clear_blacklist_for(&new_urls);
            }
            self.pending_announcement = Some((announcement, true));
            self.try_launch_pending(connector, relay_rtt, session_started, relay_bridge);
        } else if !self.upgrade.in_flight.load(Ordering::SeqCst) {
            self.pending_announcement = Some((announcement, false));
            self.try_launch_pending(connector, relay_rtt, session_started, relay_bridge);
        }
    }

    pub(in crate::reverse) fn tick(
        &mut self,
        connector: &ReverseConnector,
        relay_rtt: Option<Duration>,
        session_started: Instant,
        relay_bridge: &Arc<ReverseBridge>,
    ) {
        if self.upgrade.in_flight.load(Ordering::SeqCst) {
            return;
        }
        if self.pending_announcement.is_some() {
            self.try_launch_pending(connector, relay_rtt, session_started, relay_bridge);
            return;
        }
        let Some((ref announcement, received_at)) = self.cached else {
            return;
        };
        let fresh = announcement.ttl_sec > 0
            && received_at.elapsed() < Duration::from_secs(announcement.ttl_sec);
        if !fresh {
            return;
        }
        let retry_cooldown = self.deferred_for_cooldown
            && connector
                .direct_policy
                .lock()
                .is_ok_and(|policy| !policy.in_cooldown(Instant::now()));
        let retry_rtt = !self.is_sse
            && relay_rtt.is_some()
            && self.rtt_reeval_needed.swap(false, Ordering::SeqCst);
        if retry_cooldown || retry_rtt {
            self.deferred_for_cooldown = false;
            self.pending_announcement = Some((announcement.clone(), retry_rtt));
            self.try_launch_pending(connector, relay_rtt, session_started, relay_bridge);
        }
    }

    fn try_launch_pending(
        &mut self,
        connector: &ReverseConnector,
        relay_rtt: Option<Duration>,
        session_started: Instant,
        relay_bridge: &Arc<ReverseBridge>,
    ) {
        if self.upgrade.in_flight.load(Ordering::SeqCst) {
            return;
        }
        let Some((announcement, bypass_cooldown)) = self.pending_announcement.take() else {
            return;
        };
        let probe_cancel = Arc::new(AtomicBool::new(false));
        let outcome = connector.spawn_direct_upgrade(
            announcement.clone(),
            relay_rtt,
            self.is_sse,
            session_started,
            Arc::clone(relay_bridge),
            self.upgrade.tx.clone(),
            Arc::clone(&self.upgrade.in_flight),
            if self.is_sse {
                None
            } else {
                Some(Arc::clone(&self.rtt_reeval_needed))
            },
            bypass_cooldown,
            Some(self.diag_tx.clone()),
            Arc::clone(&probe_cancel),
        );
        match outcome {
            UpgradeStart::Started => {
                self.active_cancel = Some(probe_cancel);
                self.deferred_for_cooldown = false;
                let _ = crate::reverse::state::update_probe_summary_for_generation(
                    &connector.paths,
                    self.relay_generation,
                    DirectProbeSummary {
                        outcome: "probing".to_string(),
                        reason: None,
                        relay_rtt_ms: relay_rtt
                            .map(|duration| duration.as_millis().min(u64::MAX as u128) as u64),
                        winner_endpoint: None,
                        winner_rtt_ms: None,
                        candidates: Vec::new(),
                        updated_at_ms: crate::reverse::state::now_ms(),
                    },
                );
            }
            UpgradeStart::InCooldown => {
                self.deferred_for_cooldown = true;
            }
            UpgradeStart::InFlight => {
                // Another attempt is still winding down; keep queued for next tick.
                self.pending_announcement = Some((announcement, bypass_cooldown));
            }
            UpgradeStart::Skipped => {}
        }
    }
}

enum UpgradeStart {
    Started,
    InCooldown,
    InFlight,
    Skipped,
}

impl ReverseConnector {
    #[allow(clippy::too_many_arguments)]
    fn spawn_direct_upgrade(
        &self,
        mut announcement: DirectEndpointsAnnouncement,
        relay_rtt: Option<Duration>,
        is_sse: bool,
        session_started: Instant,
        relay_bridge: Arc<ReverseBridge>,
        upgrade_tx: mpsc::Sender<PromotedDirectWss>,
        upgrade_in_flight: Arc<AtomicBool>,
        rtt_reeval_needed: Option<Arc<AtomicBool>>,
        bypass_cooldown: bool,
        diag_tx: Option<mpsc::Sender<DirectProbeSummary>>,
        probe_cancel: Arc<AtomicBool>,
    ) -> UpgradeStart {
        let now = Instant::now();
        let relay_rtt_ms =
            relay_rtt.map(|duration| duration.as_millis().min(u64::MAX as u128) as u64);
        let emit_diag = |tx: &Option<mpsc::Sender<DirectProbeSummary>>, summary: DirectProbeSummary| {
            if let Some(sender) = tx {
                let _ = sender.send(summary);
            }
        };
        {
            let Ok(mut policy) = self.direct_policy.lock() else {
                return UpgradeStart::Skipped;
            };
            if !bypass_cooldown && policy.in_cooldown(now) {
                emit_diag(
                    &diag_tx,
                    DirectProbeSummary {
                        outcome: "skipped".to_string(),
                        reason: Some("direct probe in cooldown".to_string()),
                        relay_rtt_ms,
                        winner_endpoint: None,
                        winner_rtt_ms: None,
                        candidates: Vec::new(),
                        updated_at_ms: crate::reverse::state::now_ms(),
                    },
                );
                return UpgradeStart::InCooldown;
            }
            announcement
                .candidates
                .retain(|candidate| !policy.is_blacklisted(&candidate.url, now));
            if announcement.candidates.is_empty() {
                emit_diag(
                    &diag_tx,
                    DirectProbeSummary {
                        outcome: "skipped".to_string(),
                        reason: Some("no non-blacklisted direct candidates".to_string()),
                        relay_rtt_ms,
                        winner_endpoint: None,
                        winner_rtt_ms: None,
                        candidates: Vec::new(),
                        updated_at_ms: crate::reverse::state::now_ms(),
                    },
                );
                return UpgradeStart::Skipped;
            }
            if upgrade_in_flight.swap(true, Ordering::SeqCst) {
                return UpgradeStart::InFlight;
            }
            policy.mark_attempt(now);
        }

        let connector = self.clone();
        let accepts_diag = announcement.accepts_diag;
        thread::spawn(move || {
            let _reset = ResetAtomicBoolOnDrop(Arc::clone(&upgrade_in_flight));
            let stop_bridge = Arc::clone(&connector.bridge);
            let stopping: Arc<dyn Fn() -> bool + Send + Sync> =
                Arc::new(move || stop_bridge.is_stopping());
            let report = probe_candidates(&announcement, stopping, Arc::clone(&probe_cancel));
            if probe_cancel.load(Ordering::SeqCst) {
                return;
            }
            let Some(winner) = report.winner else {
                let reason = report.setup_error.unwrap_or_else(|| {
                    format!(
                        "all {} direct candidate probe(s) failed",
                        report.results.len()
                    )
                });
                let detail = report
                    .results
                    .iter()
                    .map(|item| {
                        format!(
                            "{}({})={}:{}",
                            item.endpoint,
                            item.scope,
                            item.stage.as_deref().unwrap_or(item.outcome.as_str()),
                            item.error.as_deref().unwrap_or("unknown")
                        )
                    })
                    .collect::<Vec<_>>()
                    .join("; ");
                let _ = append_log(
                    &connector.paths,
                    &format!("reverse direct probe no winner: {reason}; {detail}"),
                );
                if let Some(ref sender) = diag_tx {
                    let _ = sender.send(DirectProbeSummary {
                        outcome: "no_winner".to_string(),
                        reason: Some(reason),
                        relay_rtt_ms,
                        winner_endpoint: None,
                        winner_rtt_ms: None,
                        candidates: report.results,
                        updated_at_ms: crate::reverse::state::now_ms(),
                    });
                }
                return;
            };
            let winner_endpoint = crate::reverse::state::sanitize_endpoint(&winner.candidate.url);
            let winner_rtt_ms = winner.rtt.as_millis().min(u64::MAX as u128) as u64;
            if !DirectUpgradePolicy::should_upgrade(relay_rtt, winner.rtt, is_sse) {
                let reason = match relay_rtt_ms {
                    Some(relay_ms) => format!(
                        "direct RTT {winner_rtt_ms}ms did not beat relay RTT {relay_ms}ms by hysteresis threshold"
                    ),
                    None => format!(
                        "initial direct RTT {winner_rtt_ms}ms exceeded threshold before relay RTT sample"
                    ),
                };
                let _ = append_log(
                    &connector.paths,
                    &format!("reverse direct upgrade skipped url={winner_endpoint}: {reason}"),
                );
                if let Some(ref sender) = diag_tx {
                    let _ = sender.send(DirectProbeSummary {
                        outcome: "policy_rejected".to_string(),
                        reason: Some(reason),
                        relay_rtt_ms,
                        winner_endpoint: Some(winner_endpoint),
                        winner_rtt_ms: Some(winner_rtt_ms),
                        candidates: report.results,
                        updated_at_ms: crate::reverse::state::now_ms(),
                    });
                }
                if relay_rtt.is_none()
                    && !is_sse
                    && let Some(flag) = rtt_reeval_needed
                {
                    flag.store(true, Ordering::SeqCst);
                }
                return;
            }
            if connector.bridge.is_stopping() || probe_cancel.load(Ordering::SeqCst) {
                return;
            }
            // Runtime re-probes wait for a brief quiet window so active
            // streaming or large artifact transfers are not interrupted mid-flight.
            if session_started.elapsed() > INITIAL_IMMEDIATE_UPGRADE_WINDOW {
                let wait_deadline = Instant::now() + IDLE_WAIT_MAX;
                while !relay_bridge.quiet_for(IDLE_QUIET_WINDOW) {
                    if connector.bridge.is_stopping()
                        || probe_cancel.load(Ordering::SeqCst)
                        || Instant::now() >= wait_deadline
                    {
                        if !connector.bridge.is_stopping() && !probe_cancel.load(Ordering::SeqCst) {
                            let reason = "relay traffic did not reach quiet window before upgrade timeout".to_string();
                            let _ = append_log(
                                &connector.paths,
                                &format!("reverse direct upgrade deferred url={winner_endpoint}: {reason}"),
                            );
                            if let Some(ref sender) = diag_tx {
                                let _ = sender.send(DirectProbeSummary {
                                    outcome: "idle_timeout".to_string(),
                                    reason: Some(reason),
                                    relay_rtt_ms,
                                    winner_endpoint: Some(winner_endpoint),
                                    winner_rtt_ms: Some(winner_rtt_ms),
                                    candidates: report.results,
                                    updated_at_ms: crate::reverse::state::now_ms(),
                                });
                            }
                        }
                        return;
                    }
                    thread::sleep(Duration::from_millis(100));
                }
            }
            // Activation commit boundary: cancellation is only permitted before
            // initiating the Direct WSS handshake with Control. Once we start
            // connecting, Control may activate this candidate and close Relay;
            // aborting after this point would drop both connections.
            if connector.bridge.is_stopping() || probe_cancel.load(Ordering::SeqCst) {
                return;
            }
            let Ok(candidate_gen) = connector.allocate_generation() else {
                return;
            };
            let candidate_bridge = connector.new_bridge();
            let connect_result = connector.connect_wss_with_bridge(
                &candidate_bridge,
                candidate_gen,
                WssTarget::Direct {
                    scope: &winner.candidate.scope,
                    spki_sha256: &winner.spki_sha256,
                    url: &winner.candidate.url,
                },
            );
            let (mut socket, protocol) = match connect_result {
                Ok(pair) => pair,
                Err(error) => {
                    let _ = append_log(
                        &connector.paths,
                        &format!(
                            "reverse direct upgrade connect failed url={}: {error}",
                            winner.candidate.url
                        ),
                    );
                    if let Some(ref sender) = diag_tx {
                        let _ = sender.send(DirectProbeSummary {
                            outcome: "connect_failed".to_string(),
                            reason: Some(error),
                            relay_rtt_ms,
                            winner_endpoint: Some(winner_endpoint),
                            winner_rtt_ms: Some(winner_rtt_ms),
                            candidates: report.results,
                            updated_at_ms: crate::reverse::state::now_ms(),
                        });
                    }
                    candidate_bridge.close();
                    return;
                }
            };
            let acknowledged = protocol.acknowledged();
            let mut sent_through = 0_u64;
            let deadline = Instant::now() + DIRECT_CANDIDATE_READY_TIMEOUT;
            while !candidate_bridge.is_stopping() && Instant::now() < deadline {
                if connector
                    .flush_wss_responses_with_bridge(
                        &candidate_bridge,
                        &mut socket,
                        acknowledged,
                        &mut sent_through,
                    )
                    .is_err()
                {
                    candidate_bridge.close();
                    let _ = socket.close(None);
                    return;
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
                            // Hand off immediately before disk I/O so the main loop
                            // receives PromotedDirectWss without racing Control's close
                            // of the superseded Relay connection.
                            let probe_summary = DirectProbeSummary {
                                outcome: "upgraded".to_string(),
                                reason: None,
                                relay_rtt_ms,
                                winner_endpoint: Some(winner_endpoint),
                                winner_rtt_ms: Some(winner_rtt_ms),
                                candidates: report.results,
                                updated_at_ms: crate::reverse::state::now_ms(),
                            };
                            let _ = upgrade_tx.send(PromotedDirectWss {
                                accepts_diag,
                                bridge: candidate_bridge,
                                connected_at: Instant::now(),
                                generation: candidate_gen,
                                probe_summary,
                                protocol,
                                rtt: winner.rtt,
                                scope: winner.candidate.scope,
                                sent_through,
                                socket,
                                url: winner.candidate.url,
                            });
                            return;
                        } else if text.starts_with("DSR2:state:") || text.starts_with("DSR2:ctrl:")
                        {
                            // Ignore non-terminal state/ctrl during direct candidate promotion.
                        } else if connector
                            .accept_wss_ack_with_bridge(
                                &candidate_bridge,
                                text.as_str(),
                                sent_through,
                            )
                            .is_err()
                        {
                            candidate_bridge.close();
                            let _ = socket.close(None);
                            return;
                        }
                    }
                    Ok(Message::Close(_)) | Err(WebSocketError::ConnectionClosed) => {
                        candidate_bridge.close();
                        return;
                    }
                    Err(WebSocketError::Io(error))
                        if matches!(
                            error.kind(),
                            std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                        ) => {}
                    Ok(_) => {}
                    Err(_) => {
                        candidate_bridge.close();
                        return;
                    }
                }
            }
            if !candidate_bridge.is_stopping() {
                let reason = "direct candidate timed out waiting for DSR2:ready".to_string();
                let _ = append_log(
                    &connector.paths,
                    &format!("reverse direct upgrade ready timeout url={winner_endpoint}"),
                );
                if let Some(ref sender) = diag_tx {
                    let _ = sender.send(DirectProbeSummary {
                        outcome: "ready_timeout".to_string(),
                        reason: Some(reason),
                        relay_rtt_ms,
                        winner_endpoint: Some(winner_endpoint),
                        winner_rtt_ms: Some(winner_rtt_ms),
                        candidates: report.results,
                        updated_at_ms: crate::reverse::state::now_ms(),
                    });
                }
            }
            candidate_bridge.close();
            let _ = socket.close(None);
        });
        UpgradeStart::Started
    }
}

pub(super) fn parse_endpoints_control(data: &str) -> Option<DirectEndpointsAnnouncement> {
    let value = serde_json::from_str::<serde_json::Value>(data).ok()?;
    if value.get("type").and_then(|v| v.as_str()) != Some("endpoints") {
        // Forward-compatibility: ignore unknown control message types.
        return None;
    }
    serde_json::from_value::<DirectEndpointsAnnouncement>(value).ok()
}

pub(super) type CandidateSignature = (String, Vec<(String, String, String, u32)>);

pub(super) fn candidate_signature(announcement: &DirectEndpointsAnnouncement) -> CandidateSignature {
    // Exclude rotating probe_token and ttl_sec so periodic refreshes do not
    // look like candidate configuration changes.
    (
        announcement.spki_sha256.clone(),
        announcement
            .candidates
            .iter()
            .map(|candidate| {
                (
                    candidate.url.clone(),
                    candidate.probe_url.clone(),
                    candidate.scope.clone(),
                    candidate.priority,
                )
            })
            .collect(),
    )
}

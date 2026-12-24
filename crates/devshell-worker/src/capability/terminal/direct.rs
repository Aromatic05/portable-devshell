//! Direct TUI <-> Worker WebRTC DataChannel terminal offload.
//!
//! Control authorizes a single `(terminalId, generation, takeover, seqOffset)`
//! tuple via `terminal.directOffer` and relays the SDP offer/answer. Once the
//! `str0m` DataChannel opens directly between TUI and Worker, this module
//! serves the standard `Endpoint` / `FrameProtocol` / `Envelope` / `StreamPacket`
//! `terminal.attach` protocol scoped strictly to that authorized terminal.

mod codec;
mod session;

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use serde_json::json;

use crate::capability::rpc::error::RpcError;
use crate::capability::rpc::lease::lease_owner;
use crate::capability::rpc::request::RpcOwner;
use crate::transport::webrtc_bridge::{self, DirectChannelSender};

use super::adapter::TerminalManager;
use super::model::{TerminalDescriptor, TerminalDirectOfferInput, TerminalDirectOfferResult};

pub use session::TerminalStreamFactory;
use session::serve_direct_channel;

pub fn accept_direct_offer(
    manager: &TerminalManager,
    input: TerminalDirectOfferInput,
    owner: Option<&RpcOwner>,
) -> Result<TerminalDirectOfferResult, RpcError> {
    if input.sdp.trim().is_empty() {
        return Err(RpcError::new("target.invalid", "SDP offer is required."));
    }
    let client = manager.require_client()?;
    let normalized_owner = lease_owner(owner);
    client.call_rpc(
        "process.v1.terminalAuthorize",
        json!({ "id": input.terminal_id, "owner": normalized_owner }),
        Duration::from_secs(5),
    )?;
    let described = client.call_rpc(
        "process.v1.describe",
        json!({ "id": input.terminal_id }),
        Duration::from_secs(5),
    )?;
    let session: TerminalDescriptor = serde_json::from_value(described["terminal"].clone())
        .map_err(|err| RpcError::new("process.hostFailed", err.to_string()))?;
    if session.generation != input.generation {
        return Err(RpcError::new(
            "instance.conflict",
            "Terminal generation changed.",
        ));
    }
    if !session.pty && input.takeover {
        return Err(RpcError::new(
            "target.invalid",
            "Pipe tasks are read-only and do not support takeover.",
        ));
    }

    let (answer_sdp, handle) =
        webrtc_bridge::accept_offer_in_process(&input.sdp, &input.stun_servers, &[], &[])
            .map_err(|err| RpcError::new("terminal.directFailed", err))?;

    let manager_clone = manager.clone();
    let instance_name = input
        .instance
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| manager.instance_name().to_string());
    let authorized = AuthorizedDirectScope {
        terminal_id: input.terminal_id,
        generation: input.generation,
        allow_takeover: input.takeover,
        instance: instance_name,
        seq_offset: input.seq_offset,
        owner: normalized_owner,
    };

    std::thread::spawn(move || {
        serve_direct_channel(manager_clone, authorized, handle);
    });

    Ok(TerminalDirectOfferResult { sdp: answer_sdp })
}

#[derive(Clone)]
pub(super) struct AuthorizedDirectScope {
    pub(super) terminal_id: String,
    pub(super) generation: u64,
    pub(super) allow_takeover: bool,
    pub(super) instance: String,
    pub(super) seq_offset: i64,
    pub(super) owner: Option<RpcOwner>,
}

impl AuthorizedDirectScope {
    pub(super) fn to_client_seq(&self, worker_seq: u64) -> u64 {
        (worker_seq as i64).saturating_add(self.seq_offset).max(0) as u64
    }

    pub(super) fn to_worker_seq(&self, client_seq: u64) -> u64 {
        (client_seq as i64).saturating_sub(self.seq_offset).max(0) as u64
    }
}

type DirectCloser = Arc<dyn Fn() + Send + Sync>;
type DirectRegistry = Mutex<HashMap<String, Vec<(u64, DirectCloser)>>>;

static ACTIVE_DIRECT_SENDERS: OnceLock<DirectRegistry> = OnceLock::new();
static NEXT_DIRECT_REGISTRATION_ID: AtomicU64 = AtomicU64::new(1);

fn active_direct_registry() -> &'static DirectRegistry {
    ACTIVE_DIRECT_SENDERS.get_or_init(|| Mutex::new(HashMap::new()))
}

pub(super) fn register_direct_closer(terminal_id: &str, closer: DirectCloser) -> u64 {
    let id = NEXT_DIRECT_REGISTRATION_ID.fetch_add(1, Ordering::Relaxed);
    if let Ok(mut guard) = active_direct_registry().lock() {
        guard
            .entry(terminal_id.to_string())
            .or_default()
            .push((id, closer));
    }
    id
}

pub(super) fn register_direct_sender(terminal_id: &str, sender: DirectChannelSender) -> u64 {
    register_direct_closer(terminal_id, Arc::new(move || sender.close()))
}

pub(super) fn unregister_direct_sender(terminal_id: &str, id: u64) {
    if let Ok(mut guard) = active_direct_registry().lock()
        && let Some(entries) = guard.get_mut(terminal_id)
    {
        entries.retain(|(entry_id, _)| *entry_id != id);
        if entries.is_empty() {
            guard.remove(terminal_id);
        }
    }
}

pub fn invalidate_direct_sessions(terminal_id: &str) -> usize {
    let senders = active_direct_registry()
        .lock()
        .ok()
        .and_then(|mut guard| guard.remove(terminal_id))
        .unwrap_or_default();
    let count = senders.len();
    for (_, closer) in senders {
        closer();
    }
    count
}

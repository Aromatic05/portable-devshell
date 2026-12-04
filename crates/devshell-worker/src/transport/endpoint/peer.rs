use std::time::{SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::transport::envelope::Envelope;
use crate::transport::packet::{Packet, RpcError, RpcPacket, StreamError, StreamPacket};

pub const PEER_AUTH_PORT: &str = "transport";
pub const PEER_AUTH_METHOD: &str = "transport.peer.auth";
pub const PEER_PING_METHOD: &str = "transport.peer.ping";
const PEER_AUTH_DOMAIN: &str = "devshell-peer-auth-v1";
const MIN_SESSION_SECRET_BYTES: usize = 16;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerScope {
    pub grant_id: String,
    pub peer_host: String,
    pub allowed_ports: Vec<String>,
    pub expires_at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub metadata: Option<Value>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerGrant {
    pub grant_id: String,
    pub initiator_host: String,
    pub target_host: String,
    pub allowed_ports: Vec<String>,
    pub expires_at: u64,
    pub session_secret: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub metadata: Option<Value>,
}

impl PeerGrant {
    pub fn scope_for(&self, local_host: &str) -> Result<PeerScope, String> {
        if self.initiator_host == self.target_host {
            return Err(format!(
                "Peer grant {} cannot connect host {} to itself.",
                self.grant_id, self.initiator_host
            ));
        }
        let secret_len = URL_SAFE_NO_PAD
            .decode(self.session_secret.as_bytes())
            .map_err(|err| format!("invalid base64url sessionSecret: {err}"))?
            .len();
        if secret_len < MIN_SESSION_SECRET_BYTES {
            return Err(format!(
                "Peer grant {} sessionSecret must be at least {MIN_SESSION_SECRET_BYTES} bytes.",
                self.grant_id
            ));
        }
        let peer_host = if local_host == self.initiator_host {
            self.target_host.clone()
        } else if local_host == self.target_host {
            self.initiator_host.clone()
        } else {
            return Err(format!(
                "Peer grant {} does not match local host {local_host}.",
                self.grant_id
            ));
        };
        Ok(PeerScope {
            grant_id: self.grant_id.clone(),
            peer_host,
            allowed_ports: self.allowed_ports.clone(),
            expires_at: self.expires_at,
            metadata: self.metadata.clone(),
        })
    }
}

impl PeerScope {
    pub fn is_expired(&self, now_ms: u64) -> bool {
        now_ms >= self.expires_at
    }

    pub fn allows_port(&self, port: &str) -> bool {
        self.allowed_ports.iter().any(|allowed| allowed == port)
    }
}

pub fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub fn generate_peer_nonce() -> Result<String, String> {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).map_err(|err| format!("failed to generate peer nonce: {err}"))?;
    Ok(URL_SAFE_NO_PAD.encode(bytes))
}

pub fn compute_peer_auth_proof(
    session_secret: &str,
    grant_id: &str,
    role: &str,
    initiator_host: &str,
    target_host: &str,
    initiator_nonce: &str,
    target_nonce: &str,
) -> Result<String, String> {
    let key = URL_SAFE_NO_PAD
        .decode(session_secret.as_bytes())
        .map_err(|err| format!("invalid base64url sessionSecret: {err}"))?;
    if key.len() < MIN_SESSION_SECRET_BYTES {
        return Err(format!(
            "Peer sessionSecret must be at least {MIN_SESSION_SECRET_BYTES} bytes."
        ));
    }
    let message = format!(
        "{PEER_AUTH_DOMAIN}\n{grant_id}\n{role}\n{initiator_host}\n{target_host}\n{initiator_nonce}\n{target_nonce}"
    );
    let mac = hmac_sha256(&key, message.as_bytes());
    Ok(URL_SAFE_NO_PAD.encode(mac))
}

pub fn verify_peer_auth_proof(
    expected_proof: &str,
    session_secret: &str,
    grant_id: &str,
    role: &str,
    initiator_host: &str,
    target_host: &str,
    initiator_nonce: &str,
    target_nonce: &str,
) -> Result<bool, String> {
    let actual = compute_peer_auth_proof(
        session_secret,
        grant_id,
        role,
        initiator_host,
        target_host,
        initiator_nonce,
        target_nonce,
    )?;
    Ok(constant_time_eq(expected_proof.as_bytes(), actual.as_bytes()))
}

pub fn check_peer_inbound_scope(
    envelope: &Envelope,
    scope: &PeerScope,
    now_ms: u64,
) -> Result<(), String> {
    if envelope.source.host != scope.peer_host {
        return Err(format!(
            "Peer source host {} does not match authenticated host {}.",
            envelope.source.host, scope.peer_host
        ));
    }
    if envelope.dest.host == "*" {
        return Err("Direct peer links do not permit wildcard broadcast destinations.".to_string());
    }
    if scope.is_expired(now_ms) {
        return Err(format!("Peer grant {} has expired.", scope.grant_id));
    }
    if is_peer_liveness_ping(envelope) {
        return Ok(());
    }
    match &envelope.packet {
        Packet::Rpc(RpcPacket::Error { .. }) | Packet::Stream(StreamPacket::Cancel { .. }) => {
            return Ok(());
        }
        _ => {}
    }
    if !scope.allows_port(&envelope.dest.port) {
        return Err(format!(
            "Peer grant {} does not permit port {}.",
            scope.grant_id, envelope.dest.port
        ));
    }
    Ok(())
}

pub fn build_peer_scope_denied_reply(envelope: &Envelope, message: String) -> Option<Envelope> {
    match &envelope.packet {
        Packet::Rpc(RpcPacket::Request { id, .. }) => Some(Envelope {
            source: envelope.dest.clone(),
            dest: envelope.source.clone(),
            packet: Packet::Rpc(RpcPacket::Error {
                id: id.clone(),
                error: RpcError {
                    message,
                    code: Some("permission_denied".to_string()),
                    details: None,
                    retryable: Some(false),
                },
            }),
        }),
        Packet::Stream(StreamPacket::Open { id, .. }) => Some(Envelope {
            source: envelope.dest.clone(),
            dest: envelope.source.clone(),
            packet: Packet::Stream(StreamPacket::Cancel {
                id: id.clone(),
                error: Some(StreamError {
                    message,
                    code: Some("permission_denied".to_string()),
                    details: None,
                    retryable: Some(false),
                }),
            }),
        }),
        _ => None,
    }
}

pub fn is_peer_liveness_ping(envelope: &Envelope) -> bool {
    if envelope.dest.port != PEER_AUTH_PORT {
        return false;
    }
    matches!(
        &envelope.packet,
        Packet::Rpc(RpcPacket::Request { method, .. }) if method == PEER_PING_METHOD
    ) || matches!(
        &envelope.packet,
        Packet::Rpc(RpcPacket::Reply { .. } | RpcPacket::Error { .. })
    )
}

fn constant_time_eq(left: &[u8], right: &[u8]) -> bool {
    if left.len() != right.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&a, &b) in left.iter().zip(right.iter()) {
        diff |= a ^ b;
    }
    diff == 0
}

fn hmac_sha256(key: &[u8], message: &[u8]) -> [u8; 32] {
    const BLOCK_SIZE: usize = 64;
    let mut key_block = [0u8; BLOCK_SIZE];
    if key.len() > BLOCK_SIZE {
        let digest = Sha256::digest(key);
        key_block[..32].copy_from_slice(&digest);
    } else {
        key_block[..key.len()].copy_from_slice(key);
    }

    let mut i_pad = [0u8; BLOCK_SIZE];
    let mut o_pad = [0u8; BLOCK_SIZE];
    for i in 0..BLOCK_SIZE {
        i_pad[i] = key_block[i] ^ 0x36;
        o_pad[i] = key_block[i] ^ 0x5c;
    }

    let mut inner = Sha256::new();
    inner.update(i_pad);
    inner.update(message);
    let inner_digest = inner.finalize();

    let mut outer = Sha256::new();
    outer.update(o_pad);
    outer.update(inner_digest);
    let out = outer.finalize();
    let mut result = [0u8; 32];
    result.copy_from_slice(&out);
    result
}

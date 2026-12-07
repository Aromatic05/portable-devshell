use std::time::{SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use ring::hmac;
use serde::{Deserialize, Serialize};

use crate::transport::envelope::Envelope;
use crate::transport::packet::{Packet, RpcPacket};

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
    pub expires_at: u64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerGrant {
    pub grant_id: String,
    pub initiator_host: String,
    pub target_host: String,
    pub expires_at: u64,
    pub session_secret: String,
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
            expires_at: self.expires_at,
        })
    }
}

impl PeerScope {
    pub fn is_expired(&self, now_ms: u64) -> bool {
        now_ms >= self.expires_at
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
    let key = peer_auth_key(session_secret)?;
    let message = peer_auth_message(
        grant_id,
        role,
        initiator_host,
        target_host,
        initiator_nonce,
        target_nonce,
    );
    Ok(URL_SAFE_NO_PAD.encode(hmac::sign(&key, message.as_bytes()).as_ref()))
}

#[allow(clippy::too_many_arguments)]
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
    let key = peer_auth_key(session_secret)?;
    let Ok(proof) = URL_SAFE_NO_PAD.decode(expected_proof) else {
        return Ok(false);
    };
    let message = peer_auth_message(
        grant_id,
        role,
        initiator_host,
        target_host,
        initiator_nonce,
        target_nonce,
    );
    Ok(URL_SAFE_NO_PAD.encode(&proof) == expected_proof
        && hmac::verify(&key, message.as_bytes(), &proof).is_ok())
}

fn peer_auth_key(secret: &str) -> Result<hmac::Key, String> {
    let bytes = URL_SAFE_NO_PAD
        .decode(secret)
        .map_err(|err| format!("invalid base64url sessionSecret: {err}"))?;
    if bytes.len() < MIN_SESSION_SECRET_BYTES {
        return Err(format!(
            "Peer sessionSecret must be at least {MIN_SESSION_SECRET_BYTES} bytes."
        ));
    }
    Ok(hmac::Key::new(hmac::HMAC_SHA256, &bytes))
}

fn peer_auth_message(
    grant_id: &str,
    role: &str,
    initiator_host: &str,
    target_host: &str,
    initiator_nonce: &str,
    target_nonce: &str,
) -> String {
    format!(
        "{PEER_AUTH_DOMAIN}\n{grant_id}\n{role}\n{initiator_host}\n{target_host}\n{initiator_nonce}\n{target_nonce}"
    )
}

pub fn is_peer_liveness_ping(envelope: &Envelope) -> bool {
    if envelope.dest.port != PEER_AUTH_PORT || envelope.source.port != PEER_AUTH_PORT {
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

//! End-to-end secure sessions. RFC 9180 HPKE Auth establishes a bidirectional
//! session once per grant (and on rekey); Control's ES256 credential binds
//! static X25519 keys to hosts and grants; steady-state envelopes use
//! AES-256-GCM with keys exported from the HPKE context and explicit sequence
//! numbers for reorder-tolerant replay protection.
use std::collections::{HashMap, VecDeque};

use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use hpke::{
    Deserializable, Kem, OpModeR, OpModeS, Serializable, aead::AesGcm256, kdf::HkdfSha256,
    kem::X25519HkdfSha256 as DhKem, setup_receiver, setup_sender,
};
use prost::Message;
use ring::aead::{AES_256_GCM, Aad, LessSafeKey, Nonce, UnboundKey};
use ring::rand::{SecureRandom, SystemRandom};
use ring::signature::{ECDSA_P256_SHA256_FIXED, UnparsedPublicKey};
use serde::Deserialize;
use serde_json::Value;

use super::peer::now_epoch_ms;
use crate::transport::envelope::{Address, Envelope, EnvelopeDecoder, encode};
use crate::transport::packet::{Packet, RpcPacket, SecureBody, SecurePacket, StreamPacket};
use crate::transport::wire::generated::{SecureInitPayload, SecureRecordPayload};

pub const SECURE_PORT: &str = "secure";
const SESSION_INFO_DOMAIN: &str = "devshell-secure-session-v1";
const INIT_AAD_DOMAIN: &str = "devshell-secure-init-v1";
const RECORD_AAD_DOMAIN: &str = "devshell-secure-record-v1";
const EXPORT_S2R_KEY: &[u8] = b"devshell-session-s2r-key-v1";
const EXPORT_S2R_IV: &[u8] = b"devshell-session-s2r-iv-v1";
const EXPORT_R2S_KEY: &[u8] = b"devshell-session-r2s-key-v1";
const EXPORT_R2S_IV: &[u8] = b"devshell-session-r2s-iv-v1";
const HEADER: &[u8] = br#"{"alg":"ES256","typ":"devshell-peer-v1"}"#;
const SESSION_ID_BYTES: usize = 16;
const REPLAY_WINDOW: u64 = 1024;
const MAX_SEQUENCE: u64 = (1u64 << 53) - 1;
const MAX_SESSION_PACKETS: u64 = 1u64 << 24;
const MAX_SESSIONS_PER_GRANT: usize = 32;
const MAX_PENDING_SESSIONS: usize = 32;
const MAX_SEEN_SESSIONS: usize = 4096;
const MAX_INITS_PER_GRANT: usize = 256;
const DEFAULT_RENEWAL_RETRY_MS: u64 = 2_000;

type PublicKey = <DhKem as Kem>::PublicKey;
type PrivateKey = <DhKem as Kem>::PrivateKey;
type SessionId = [u8; SESSION_ID_BYTES];

#[derive(Clone, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
struct Credential {
    grant_id: String,
    initiator_host: String,
    target_host: String,
    initiator_key: String,
    target_key: String,
    allowed_ports: Vec<String>,
    expires_at: u64,
    metadata: Option<Value>,
}

impl Credential {
    fn endpoints(&self, local: &str) -> Result<(&str, &str, &str), String> {
        if local == self.initiator_host {
            Ok((&self.initiator_key, &self.target_key, &self.target_host))
        } else if local == self.target_host {
            Ok((&self.target_key, &self.initiator_key, &self.initiator_host))
        } else {
            Err("Credential does not belong to this endpoint.".into())
        }
    }

    fn permits_initial(&self, e: &Envelope) -> bool {
        if e.source.host != self.initiator_host
            || e.dest.host != self.target_host
            || !self.allowed_ports.contains(&e.dest.port)
        {
            return false;
        }
        let Some(scope) = self.metadata.as_ref().and_then(|m| m.get("terminalScope")) else {
            return true;
        };
        if scope.get("terminalId").and_then(Value::as_str).is_none()
            || scope.get("generation").and_then(Value::as_u64).is_none()
            || scope.get("seqOffset").and_then(Value::as_i64).is_none()
            || scope
                .get("allowTakeover")
                .and_then(Value::as_bool)
                .is_none()
        {
            return false;
        }
        matches!(&e.packet, Packet::Stream(StreamPacket::Open { name, message: Some(message), .. })
            if e.dest.port == "terminal" && name == "attach"
            && message.get("terminalId") == scope.get("terminalId")
            && message.get("generation") == scope.get("generation")
            && message.get("seqOffset") == scope.get("seqOffset")
            && (message.get("takeover").and_then(Value::as_bool) != Some(true)
                || scope.get("allowTakeover").and_then(Value::as_bool) == Some(true)))
    }
}

fn decode_key(value: &str, len: usize) -> Result<Vec<u8>, String> {
    let bytes = URL_SAFE_NO_PAD
        .decode(value)
        .map_err(|_| "Invalid credential key.")?;
    if bytes.len() != len || URL_SAFE_NO_PAD.encode(&bytes) != value {
        return Err("Invalid credential key.".into());
    }
    Ok(bytes)
}

fn verify(token: &str, authority: &[u8]) -> Result<Credential, String> {
    if token.len() > 16 * 1024 {
        return Err("Peer credential too large.".into());
    }
    let (signed, signature) = token.rsplit_once('.').ok_or("Invalid credential format.")?;
    let (header, payload) = signed.split_once('.').ok_or("Invalid credential format.")?;
    if header != URL_SAFE_NO_PAD.encode(HEADER) {
        return Err("Invalid credential header.".into());
    }
    UnparsedPublicKey::new(&ECDSA_P256_SHA256_FIXED, authority)
        .verify(signed.as_bytes(), &decode_key(signature, 64)?)
        .map_err(|_| "Invalid credential signature.")?;
    let c: Credential = serde_json::from_slice(
        &URL_SAFE_NO_PAD
            .decode(payload)
            .map_err(|_| "Invalid credential payload.")?,
    )
    .map_err(|_| "Invalid credential payload.")?;
    if c.grant_id.is_empty()
        || c.initiator_host.is_empty()
        || c.target_host.is_empty()
        || c.initiator_host == c.target_host
        || c.initiator_host == "*"
        || c.target_host == "*"
        || c.allowed_ports.is_empty()
        || c.allowed_ports
            .iter()
            .any(|p| p.is_empty() || p == "peer" || p == SECURE_PORT)
        || c.expires_at <= now_epoch_ms()
        || c.expires_at > MAX_SEQUENCE
        || c.metadata.as_ref().is_some_and(|m| !m.is_object())
    {
        return Err("Invalid or expired peer credential.".into());
    }
    decode_key(&c.initiator_key, 32)?;
    decode_key(&c.target_key, 32)?;
    Ok(c)
}

fn tagged_context(
    domain: &str,
    source: &str,
    dest: &str,
    session_id: &SessionId,
) -> Result<Vec<u8>, String> {
    let mut out =
        Vec::with_capacity(12 + domain.len() + source.len() + dest.len() + session_id.len());
    for part in [domain.as_bytes(), source.as_bytes(), dest.as_bytes()] {
        let len =
            u32::try_from(part.len()).map_err(|_| "Context component too large.".to_string())?;
        out.extend_from_slice(&len.to_be_bytes());
        out.extend_from_slice(part);
    }
    out.extend_from_slice(session_id);
    Ok(out)
}

fn record_aad(prefix: &[u8], sequence: u64) -> Vec<u8> {
    let mut out = Vec::with_capacity(prefix.len() + 8);
    out.extend_from_slice(prefix);
    out.extend_from_slice(&sequence.to_be_bytes());
    out
}

fn compute_nonce(base_iv: &[u8; 12], sequence: u64) -> Nonce {
    let mut nonce = *base_iv;
    let seq = sequence.to_be_bytes();
    for i in 0..8 {
        nonce[4 + i] ^= seq[i];
    }
    Nonce::assume_unique_for_key(nonce)
}

struct ReplayWindow {
    highest: u64,
    bits: [u64; (REPLAY_WINDOW as usize) / 64],
}

impl Default for ReplayWindow {
    fn default() -> Self {
        Self {
            highest: 0,
            bits: [0; (REPLAY_WINDOW as usize) / 64],
        }
    }
}

impl ReplayWindow {
    fn allows(&self, seq: u64) -> bool {
        if seq == 0 || seq > MAX_SESSION_PACKETS {
            return false;
        }
        if seq > self.highest {
            return true;
        }
        if self.highest - seq >= REPLAY_WINDOW {
            return false;
        }
        let idx = (seq as usize) & ((REPLAY_WINDOW as usize) - 1);
        (self.bits[idx >> 6] & (1u64 << (idx & 63))) == 0
    }

    fn accept(&mut self, seq: u64) {
        if seq > self.highest {
            let delta = seq - self.highest;
            if delta >= REPLAY_WINDOW {
                self.bits = [0; (REPLAY_WINDOW as usize) / 64];
            } else {
                for s in (self.highest + 1)..=seq {
                    let idx = (s as usize) & ((REPLAY_WINDOW as usize) - 1);
                    self.bits[idx >> 6] &= !(1u64 << (idx & 63));
                }
            }
            self.highest = seq;
        }
        let idx = (seq as usize) & ((REPLAY_WINDOW as usize) - 1);
        self.bits[idx >> 6] |= 1u64 << (idx & 63);
    }
}

fn derive_session_keys(
    mut export: impl FnMut(&[u8], &mut [u8]) -> Result<(), hpke::HpkeError>,
    creator: bool,
) -> Result<(LessSafeKey, [u8; 12], LessSafeKey, [u8; 12]), String> {
    let mut s2r_key = [0u8; 32];
    let mut s2r_iv = [0u8; 12];
    let mut r2s_key = [0u8; 32];
    let mut r2s_iv = [0u8; 12];
    let res = (|| -> Result<_, String> {
        export(EXPORT_S2R_KEY, &mut s2r_key).map_err(|_| "Session key export failed.")?;
        export(EXPORT_S2R_IV, &mut s2r_iv).map_err(|_| "Session IV export failed.")?;
        export(EXPORT_R2S_KEY, &mut r2s_key).map_err(|_| "Session key export failed.")?;
        export(EXPORT_R2S_IV, &mut r2s_iv).map_err(|_| "Session IV export failed.")?;
        let (send_raw, send_iv, recv_raw, recv_iv) = if creator {
            (&s2r_key, s2r_iv, &r2s_key, r2s_iv)
        } else {
            (&r2s_key, r2s_iv, &s2r_key, s2r_iv)
        };
        let send_key = LessSafeKey::new(
            UnboundKey::new(&AES_256_GCM, send_raw).map_err(|_| "Invalid session key.")?,
        );
        let recv_key = LessSafeKey::new(
            UnboundKey::new(&AES_256_GCM, recv_raw).map_err(|_| "Invalid session key.")?,
        );
        Ok((send_key, send_iv, recv_key, recv_iv))
    })();
    s2r_key.fill(0);
    r2s_key.fill(0);
    res
}

#[derive(Clone, PartialEq, Eq, Hash)]
pub(super) struct ConversationKey {
    pub(super) first: Address,
    pub(super) second: Address,
    pub(super) protocol: &'static str,
    pub(super) id: String,
}
pub(super) struct Conversation {
    pub(super) grant_id: String,
    pub(super) origin: String,
}
#[derive(Debug)]
pub(super) struct VerifiedCredential {
    pub(super) id: String,
    pub(super) metadata: Option<Value>,
}

struct PacketInfo {
    key: Option<ConversationKey>,
    initial: bool,
    final_packet: bool,
    rpc_cancel: Option<bool>,
}

fn packet_info(e: &Envelope) -> Result<PacketInfo, String> {
    let (protocol, id, initial, final_packet, rpc_cancel) = match &e.packet {
        Packet::Rpc(packet) => {
            let (id, initial, cancel) = match packet {
                RpcPacket::Request { id, .. } => (id, true, false),
                RpcPacket::Reply { id, .. } | RpcPacket::Error { id, .. } => (id, false, false),
                RpcPacket::Cancel { id } => (id, false, true),
            };
            ("rpc", id, initial, !initial, Some(cancel))
        }
        Packet::Stream(packet) => {
            let (id, initial, final_packet) = match packet {
                StreamPacket::Open { id, .. } => (id, true, false),
                StreamPacket::Close { id, .. } | StreamPacket::Cancel { id, .. } => {
                    (id, false, true)
                }
                StreamPacket::Data { id, .. } | StreamPacket::Fin { id } => (id, false, false),
            };
            ("stream", id, initial, final_packet, None)
        }
        Packet::Event(_) => {
            return Ok(PacketInfo {
                key: None,
                initial: true,
                final_packet: true,
                rpc_cancel: None,
            });
        }
        Packet::Secure(_) => return Err("Nested secure packet.".into()),
    };
    if id.is_empty() {
        return Err("Secure packet id is missing.".into());
    }
    let (first, second) = if e.source.host < e.dest.host {
        (&e.source, &e.dest)
    } else {
        (&e.dest, &e.source)
    };
    Ok(PacketInfo {
        key: Some(ConversationKey {
            first: first.clone(),
            second: second.clone(),
            protocol,
            id: id.clone(),
        }),
        initial,
        final_packet,
        rpc_cancel,
    })
}

struct SessionState {
    grant_id: String,
    peer_host: String,
    created_seq: u64,
    send_key: LessSafeKey,
    send_iv: [u8; 12],
    recv_key: LessSafeKey,
    recv_iv: [u8; 12],
    send_aad_prefix: Vec<u8>,
    recv_aad_prefix: Vec<u8>,
    confirmed: bool,
    sent_token: String,
    token_retry_at: u64,
    send_seq: u64,
    replay: ReplayWindow,
}

impl Drop for SessionState {
    fn drop(&mut self) {
        self.send_iv.fill(0);
        self.recv_iv.fill(0);
    }
}

struct SeenSessionEntry {
    grant_id: String,
    expires_at: u64,
}

struct CredentialState {
    claims: Credential,
    previous_expires_at: u64,
    token: String,
    peer_key: PublicKey,
    active_session: Option<SessionId>,
    confirmed_sessions: VecDeque<SessionId>,
    pending_sessions: VecDeque<SessionId>,
}

pub struct SecurePeer {
    host: String,
    max_session_packets: u64,
    max_seen_sessions: usize,
    max_inits_per_grant: usize,
    renewal_retry_ms: u64,
    next_session_seq: u64,
    rng: SystemRandom,
    identity: (PrivateKey, PublicKey),
    authority: Option<Vec<u8>>,
    credentials: HashMap<String, CredentialState>,
    tokens: HashMap<String, String>,
    sessions: HashMap<SessionId, SessionState>,
    seen_sessions: HashMap<SessionId, SeenSessionEntry>,
    conversations: HashMap<ConversationKey, Conversation>,
    revoked: HashMap<String, u64>,
    invalidated: Vec<(ConversationKey, Conversation)>,
}

impl SecurePeer {
    pub fn new(host: String) -> Self {
        Self {
            host,
            max_session_packets: MAX_SESSION_PACKETS,
            max_seen_sessions: MAX_SEEN_SESSIONS,
            max_inits_per_grant: MAX_INITS_PER_GRANT,
            renewal_retry_ms: DEFAULT_RENEWAL_RETRY_MS,
            next_session_seq: 0,
            rng: SystemRandom::new(),
            identity: DhKem::gen_keypair(),
            authority: None,
            credentials: HashMap::new(),
            tokens: HashMap::new(),
            sessions: HashMap::new(),
            seen_sessions: HashMap::new(),
            conversations: HashMap::new(),
            revoked: HashMap::new(),
            invalidated: Vec::new(),
        }
    }

    #[cfg(test)]
    fn set_max_session_packets_for_test(&mut self, limit: u64) {
        assert!((1..=MAX_SESSION_PACKETS).contains(&limit));
        self.max_session_packets = limit;
    }

    #[cfg(test)]
    fn set_init_limits_for_test(&mut self, max_seen: usize, max_per_grant: usize) {
        self.max_seen_sessions = max_seen;
        self.max_inits_per_grant = max_per_grant;
    }

    #[cfg(test)]
    fn set_renewal_retry_ms_for_test(&mut self, retry_ms: u64) {
        self.renewal_retry_ms = retry_ms;
    }

    pub fn public_key(&self) -> String {
        URL_SAFE_NO_PAD.encode(self.identity.1.to_bytes())
    }

    /// Called only on the authenticated management link. Never accept roots
    /// from forwarded envelopes or from the credential itself.
    pub fn set_authority(&mut self, key: &str) -> Result<(), String> {
        let key = decode_key(key, 65)?;
        if self.authority.as_ref() != Some(&key) {
            self.authority = Some(key);
            self.credentials.clear();
            self.tokens.clear();
            self.sessions.clear();
            self.seen_sessions.clear();
            self.invalidated.extend(self.conversations.drain());
            self.revoked.clear();
        }
        Ok(())
    }

    pub fn install(&mut self, token: &str) -> Result<(), String> {
        self.state_id(token).map(|_| ())
    }

    fn state_id(&mut self, token: &str) -> Result<(String, u64), String> {
        self.state_id_with_options(token, false, None)
    }

    fn state_id_with_options(
        &mut self,
        token: &str,
        skip_prune: bool,
        expected_grant_id: Option<&str>,
    ) -> Result<(String, u64), String> {
        if !skip_prune {
            self.prune();
        }
        if let Some(id) = self.tokens.get(token) {
            if expected_grant_id.is_some_and(|expected| expected != id) {
                return Err("Secure session credential mismatch.".into());
            }
            let expires_at = self.credentials[id].claims.expires_at;
            return Ok((id.clone(), expires_at));
        }
        let c = verify(
            token,
            self.authority
                .as_deref()
                .ok_or("No trusted peer authority.")?,
        )?;
        if expected_grant_id.is_some_and(|expected| expected != c.grant_id) {
            return Err("Secure session credential mismatch.".into());
        }
        let token_expires_at = c.expires_at;
        let (local_key, peer_key, _) = c.endpoints(&self.host)?;
        if local_key != self.public_key() || self.revoked.contains_key(&c.grant_id) {
            return Err("Credential is not valid for this identity.".into());
        }
        let id = c.grant_id.clone();
        if let Some(existing) = self.credentials.get_mut(&id) {
            let mut comparable = c.clone();
            comparable.expires_at = existing.claims.expires_at;
            if comparable != existing.claims {
                return Err("Peer credential scope changed during renewal.".into());
            }
            if c.expires_at > existing.claims.expires_at {
                existing.previous_expires_at =
                    existing.previous_expires_at.max(existing.claims.expires_at);
                self.tokens.remove(&existing.token);
                existing.claims = c;
                existing.token = token.into();
                self.tokens.insert(token.into(), id.clone());
            }
            return Ok((id, token_expires_at));
        }
        let peer_key =
            PublicKey::from_bytes(&decode_key(peer_key, 32)?).map_err(|_| "Invalid peer key.")?;
        self.credentials.insert(
            id.clone(),
            CredentialState {
                claims: c,
                previous_expires_at: 0,
                token: token.into(),
                peer_key,
                active_session: None,
                confirmed_sessions: VecDeque::new(),
                pending_sessions: VecDeque::new(),
            },
        );
        self.tokens.insert(token.into(), id.clone());
        Ok((id, token_expires_at))
    }

    fn grant_seen_count(&self, grant_id: &str) -> usize {
        self.seen_sessions
            .values()
            .filter(|entry| entry.grant_id == grant_id)
            .count()
    }

    pub fn revoke(&mut self, grant_id: &str, expires_at: Option<u64>) {
        let known = self.credentials.get(grant_id).map(|s| s.claims.expires_at);
        let deadline = self
            .revoked
            .get(grant_id)
            .copied()
            .unwrap_or(0)
            .max(known.unwrap_or(0))
            .max(expires_at.or(known).unwrap_or(u64::MAX));
        self.revoked.insert(grant_id.into(), deadline);
        self.prune();
    }

    fn prune(&mut self) {
        let now = now_epoch_ms();
        self.revoked.retain(|_, expires_at| *expires_at > now);
        let mut dropped_sessions = Vec::new();
        self.credentials.retain(|_, s| {
            let keep = s.claims.expires_at > now && !self.revoked.contains_key(&s.claims.grant_id);
            if !keep {
                dropped_sessions.extend(s.confirmed_sessions.iter().copied());
                dropped_sessions.extend(s.pending_sessions.iter().copied());
            }
            keep
        });
        for sid in dropped_sessions {
            self.sessions.remove(&sid);
        }
        self.tokens
            .retain(|_, id| self.credentials.contains_key(id));
        self.seen_sessions
            .retain(|sid, entry| entry.expires_at > now || self.sessions.contains_key(sid));
        let expired: Vec<_> = self
            .conversations
            .iter()
            .filter(|(_, c)| !self.credentials.contains_key(&c.grant_id))
            .map(|(key, _)| key.clone())
            .collect();
        for key in expired {
            if let Some(conversation) = self.conversations.remove(&key) {
                self.invalidated.push((key, conversation));
            }
        }
    }

    fn remove_session(&mut self, sid: &SessionId) {
        self.sessions.remove(sid);
        let now = now_epoch_ms();
        if self
            .seen_sessions
            .get(sid)
            .is_some_and(|entry| entry.expires_at <= now)
        {
            self.seen_sessions.remove(sid);
        }
    }

    fn register_pending_session(&mut self, grant_id: &str, sid: SessionId, session: SessionState) {
        self.sessions.insert(sid, session);
        let evicted = {
            let Some(state) = self.credentials.get_mut(grant_id) else {
                self.sessions.remove(&sid);
                return;
            };
            state.pending_sessions.push_back(sid);
            let mut evicted = Vec::new();
            while state.pending_sessions.len() > MAX_PENDING_SESSIONS {
                if let Some(old) = state.pending_sessions.pop_front() {
                    evicted.push(old);
                }
            }
            evicted
        };
        for old in evicted {
            self.remove_session(&old);
        }
    }

    fn confirm_session(
        &mut self,
        grant_id: &str,
        sid: SessionId,
        new_session: Option<SessionState>,
        seen_expires_at: Option<u64>,
    ) {
        if let Some(mut session) = new_session {
            session.confirmed = true;
            self.sessions.insert(sid, session);
        } else if let Some(session) = self.sessions.get_mut(&sid) {
            session.confirmed = true;
        } else {
            return;
        }
        let Some(new_seq) = self.sessions.get(&sid).map(|s| s.created_seq) else {
            return;
        };
        let mut evicted = Vec::new();
        let current_active_sid = {
            let Some(state) = self.credentials.get_mut(grant_id) else {
                self.sessions.remove(&sid);
                return;
            };
            if let Some(expires_at) = seen_expires_at {
                let entry = self
                    .seen_sessions
                    .entry(sid)
                    .or_insert_with(|| SeenSessionEntry {
                        grant_id: grant_id.to_string(),
                        expires_at,
                    });
                entry.expires_at = entry.expires_at.max(expires_at);
            }
            state.pending_sessions.retain(|id| *id != sid);
            if !state.confirmed_sessions.contains(&sid) {
                state.confirmed_sessions.push_back(sid);
                while state.confirmed_sessions.len() > MAX_SESSIONS_PER_GRANT {
                    if let Some(old) = state.confirmed_sessions.pop_front() {
                        evicted.push(old);
                        if state.active_session == Some(old) {
                            state.active_session = None;
                        }
                    }
                }
            }
            state.active_session
        };
        for old in evicted {
            self.remove_session(&old);
        }
        let current_seq =
            current_active_sid.and_then(|active| self.sessions.get(&active).map(|s| s.created_seq));
        if current_seq.is_none_or(|seq| new_seq >= seq)
            && let Some(state) = self.credentials.get_mut(grant_id)
        {
            state.active_session = Some(sid);
        }
    }

    pub(super) fn take_invalidated(&mut self) -> Vec<(ConversationKey, Conversation)> {
        self.prune();
        std::mem::take(&mut self.invalidated)
    }

    pub(super) fn next_expiry(&self) -> Option<u64> {
        // Active sessions remain bounded by their owning credential's expires_at.
        // Scheduling a renewed session's stale initial seen_sessions timestamp
        // would pin the poll timeout to 1ms until the session ends.
        self.credentials
            .values()
            .map(|s| s.claims.expires_at)
            .chain(self.revoked.values().copied().filter(|v| *v != u64::MAX))
            .chain(
                self.seen_sessions
                    .iter()
                    .filter(|(sid, _)| !self.sessions.contains_key(*sid))
                    .map(|(_, e)| e.expires_at),
            )
            .min()
    }

    pub(super) fn forget_rpc(&mut self, id: &str, peer_host: &str, port: &str) {
        let local = Address {
            host: self.host.clone(),
            port: port.to_string(),
        };
        let remote = Address {
            host: peer_host.to_string(),
            port: port.to_string(),
        };
        let (first, second) = if local.host < remote.host {
            (local, remote)
        } else {
            (remote, local)
        };
        self.conversations.remove(&ConversationKey {
            first,
            second,
            protocol: "rpc",
            id: id.to_string(),
        });
    }

    pub(super) fn is_active(&self, id: &str) -> bool {
        self.credentials
            .get(id)
            .is_some_and(|s| s.claims.expires_at > now_epoch_ms())
            && !self.revoked.contains_key(id)
    }

    fn validate(&self, e: &Envelope, grant_id: &str, info: &PacketInfo) -> Result<(), String> {
        let c = &self
            .credentials
            .get(grant_id)
            .ok_or("Missing credential.")?
            .claims;
        let (_, _, peer) = c.endpoints(&self.host)?;
        if c.expires_at <= now_epoch_ms()
            || self.revoked.contains_key(&c.grant_id)
            || !((e.source.host == self.host && e.dest.host == peer)
                || (e.dest.host == self.host && e.source.host == peer))
        {
            return Err("Peer credential address or expiry mismatch.".into());
        }
        if info.initial {
            if !c.permits_initial(e)
                || info
                    .key
                    .as_ref()
                    .is_some_and(|k| self.conversations.contains_key(k))
            {
                return Err("Peer operation is not authorized.".into());
            }
        } else {
            let key = info.key.as_ref().ok_or("Missing operation identity.")?;
            let active = self
                .conversations
                .get(key)
                .filter(|c| c.grant_id == grant_id)
                .ok_or("Peer packet has no matching authorized operation.")?;
            if let Some(cancel) = info.rpc_cancel
                && (active.origin == e.source.host) != cancel
            {
                return Err("Invalid RPC direction.".into());
            }
        }
        Ok(())
    }

    fn commit(&mut self, e: &Envelope, grant_id: &str, info: PacketInfo) {
        if info.initial {
            if let Some(key) = info.key {
                self.conversations.insert(
                    key,
                    Conversation {
                        grant_id: grant_id.into(),
                        origin: e.source.host.clone(),
                    },
                );
            }
        } else if info.final_packet
            && let Some(key) = info.key
        {
            self.conversations.remove(&key);
        }
    }

    pub fn seal(&mut self, e: Envelope) -> Result<Envelope, String> {
        if e.source.host != self.host {
            return Err("Invalid local sender.".into());
        }
        self.prune();
        let info = packet_info(&e)?;
        let grant_id = if info.initial {
            self.credentials
                .iter()
                .find(|(_, s)| s.claims.permits_initial(&e))
                .map(|(id, _)| id.clone())
        } else {
            info.key
                .as_ref()
                .and_then(|k| self.conversations.get(k))
                .map(|c| c.grant_id.clone())
        }
        .ok_or("No authorized peer credential.")?;
        self.validate(&e, &grant_id, &info)?;

        let active_sid = self
            .credentials
            .get(&grant_id)
            .and_then(|s| s.active_session)
            .filter(|sid| {
                self.sessions
                    .get(sid)
                    .is_some_and(|s| s.confirmed && s.send_seq < self.max_session_packets)
            });

        if let Some(sid) = active_sid {
            let now = now_epoch_ms();
            let current_token = self.credentials[&grant_id].token.clone();
            let retry_ms = self.renewal_retry_ms;
            let session = self
                .sessions
                .get_mut(&sid)
                .ok_or("Missing active session.")?;
            let sequence = session.send_seq + 1;
            let should_attach = session.sent_token != current_token
                || (session.token_retry_at > 0 && now >= session.token_retry_at);
            let renewed_token = if should_attach {
                Some(current_token)
            } else {
                None
            };
            let mut ciphertext = SecureRecordPayload {
                envelope: encode(&e)?,
                credential: renewed_token.clone().unwrap_or_default(),
            }
            .encode_to_vec();
            let aad = record_aad(&session.send_aad_prefix, sequence);
            session
                .send_key
                .seal_in_place_append_tag(
                    compute_nonce(&session.send_iv, sequence),
                    Aad::from(&aad),
                    &mut ciphertext,
                )
                .map_err(|_| "Secure record encryption failed.")?;
            session.send_seq = sequence;
            if let Some(token) = renewed_token {
                session.sent_token = token;
                session.token_retry_at = if retry_ms > 0 {
                    now.saturating_add(retry_ms)
                } else {
                    0
                };
            }
            self.commit(&e, &grant_id, info);
            return Ok(Envelope {
                source: Address {
                    host: e.source.host,
                    port: SECURE_PORT.into(),
                },
                dest: Address {
                    host: e.dest.host,
                    port: SECURE_PORT.into(),
                },
                packet: Packet::Secure(SecurePacket {
                    hops: 8,
                    body: SecureBody::Record {
                        session_id: sid.to_vec(),
                        sequence,
                        ciphertext,
                    },
                }),
            });
        }

        let mut sid = [0u8; SESSION_ID_BYTES];
        self.rng
            .fill(&mut sid)
            .map_err(|_| "Failed to generate session id.")?;
        let (peer_key, token) = {
            let state = self
                .credentials
                .get(&grant_id)
                .ok_or("Missing credential.")?;
            (state.peer_key.clone(), state.token.clone())
        };
        let hpke_info = tagged_context(SESSION_INFO_DOMAIN, &e.source.host, &e.dest.host, &sid)?;
        let (enc, mut ctx) = setup_sender::<AesGcm256, HkdfSha256, DhKem>(
            &OpModeS::Auth(self.identity.clone()),
            &peer_key,
            &hpke_info,
        )
        .map_err(|_| "Secure session setup failed.")?;
        let plaintext = SecureInitPayload {
            credential: token.clone(),
            envelope: encode(&e)?,
        }
        .encode_to_vec();
        let aad = tagged_context(INIT_AAD_DOMAIN, &e.source.host, &e.dest.host, &sid)?;
        let ciphertext = ctx
            .seal(&plaintext, &aad)
            .map_err(|_| "Secure init encryption failed.")?;
        let (send_key, send_iv, recv_key, recv_iv) =
            derive_session_keys(|label, out| ctx.export(label, out), true)?;
        let send_aad_prefix =
            tagged_context(RECORD_AAD_DOMAIN, &e.source.host, &e.dest.host, &sid)?;
        let recv_aad_prefix =
            tagged_context(RECORD_AAD_DOMAIN, &e.dest.host, &e.source.host, &sid)?;
        self.next_session_seq += 1;
        let session = SessionState {
            grant_id: grant_id.clone(),
            peer_host: e.dest.host.clone(),
            created_seq: self.next_session_seq,
            send_key,
            send_iv,
            recv_key,
            recv_iv,
            send_aad_prefix,
            recv_aad_prefix,
            confirmed: false,
            sent_token: token,
            token_retry_at: 0,
            send_seq: 0,
            replay: ReplayWindow::default(),
        };
        self.register_pending_session(&grant_id, sid, session);
        self.commit(&e, &grant_id, info);
        Ok(Envelope {
            source: Address {
                host: e.source.host,
                port: SECURE_PORT.into(),
            },
            dest: Address {
                host: e.dest.host,
                port: SECURE_PORT.into(),
            },
            packet: Packet::Secure(SecurePacket {
                hops: 8,
                body: SecureBody::Init {
                    session_id: sid.to_vec(),
                    sender_key: self.identity.1.to_bytes().to_vec(),
                    encapsulated_key: enc.to_bytes().to_vec(),
                    ciphertext,
                },
            }),
        })
    }

    /// Emits an authenticated empty-envelope `SecureRecord` confirming a newly
    /// opened `SecureInit` session so unidirectional streams enter `Record` mode
    /// within 1 RTT.
    pub fn seal_ack(&mut self, session_id: &[u8]) -> Result<Option<Envelope>, String> {
        let Ok(sid): Result<SessionId, _> = session_id.try_into() else {
            return Ok(None);
        };
        self.prune();
        let (peer_host, grant_id) = {
            let Some(session) = self.sessions.get(&sid) else {
                return Ok(None);
            };
            if !session.confirmed || session.send_seq >= self.max_session_packets {
                return Ok(None);
            }
            (session.peer_host.clone(), session.grant_id.clone())
        };
        let now = now_epoch_ms();
        let Some(state) = self.credentials.get(&grant_id) else {
            return Ok(None);
        };
        if state.claims.expires_at <= now || self.revoked.contains_key(&grant_id) {
            return Ok(None);
        }
        let session = self
            .sessions
            .get_mut(&sid)
            .ok_or("Missing active session.")?;
        let sequence = session.send_seq + 1;
        let mut ciphertext = SecureRecordPayload {
            envelope: Vec::new(),
            credential: String::new(),
        }
        .encode_to_vec();
        let aad = record_aad(&session.send_aad_prefix, sequence);
        session
            .send_key
            .seal_in_place_append_tag(
                compute_nonce(&session.send_iv, sequence),
                Aad::from(&aad),
                &mut ciphertext,
            )
            .map_err(|_| "Secure ack encryption failed.")?;
        session.send_seq = sequence;
        Ok(Some(Envelope {
            source: Address {
                host: self.host.clone(),
                port: SECURE_PORT.into(),
            },
            dest: Address {
                host: peer_host,
                port: SECURE_PORT.into(),
            },
            packet: Packet::Secure(SecurePacket {
                hops: 8,
                body: SecureBody::Record {
                    session_id: sid.to_vec(),
                    sequence,
                    ciphertext,
                },
            }),
        }))
    }

    /// Cleans up an unconfirmed `Init` session or resets renewal retry state
    /// when transport transmission fails after `seal()`.
    pub fn rollback_send(&mut self, outer: &Envelope, inner: Option<&Envelope>) {
        if let Packet::Secure(packet) = &outer.packet {
            match &packet.body {
                SecureBody::Init { session_id, .. } => {
                    if let Ok(sid) = SessionId::try_from(session_id.as_slice()) {
                        let remove = self
                            .sessions
                            .get(&sid)
                            .is_some_and(|s| !s.confirmed && s.send_seq == 0);
                        if remove
                            && let Some(session) = self.sessions.remove(&sid)
                            && let Some(state) = self.credentials.get_mut(&session.grant_id)
                        {
                            state.pending_sessions.retain(|id| *id != sid);
                        }
                    }
                }
                SecureBody::Record { session_id, .. } => {
                    if let Ok(sid) = SessionId::try_from(session_id.as_slice())
                        && let Some(session) = self.sessions.get_mut(&sid)
                        && session.token_retry_at > 0
                    {
                        session.token_retry_at = 1;
                    }
                }
            }
        }
        if let Some(inner) = inner
            && let Ok(info) = packet_info(inner)
            && info.initial
            && let Some(key) = info.key
        {
            self.conversations.remove(&key);
        }
    }

    pub fn open(
        &mut self,
        outer: Envelope,
    ) -> Result<(Option<Envelope>, VerifiedCredential), String> {
        if outer.dest.host != self.host
            || outer.source.port != SECURE_PORT
            || outer.dest.port != SECURE_PORT
        {
            return Err("Secure packet is not addressed here.".into());
        }
        self.prune();
        let Packet::Secure(packet) = outer.packet else {
            return Err("Expected secure packet.".into());
        };
        match packet.body {
            SecureBody::Record {
                session_id,
                sequence,
                mut ciphertext,
            } => {
                let sid: SessionId = session_id
                    .try_into()
                    .map_err(|_| "Invalid secure session id.")?;
                let now = now_epoch_ms();
                let (grant_id, payload) = {
                    let session = self.sessions.get(&sid).ok_or("Unknown secure session.")?;
                    if session.peer_host != outer.source.host {
                        return Err("Unknown secure session.".into());
                    }
                    let state = self
                        .credentials
                        .get(&session.grant_id)
                        .ok_or("Peer credential expired or revoked.")?;
                    if state.claims.expires_at <= now
                        || self.revoked.contains_key(&session.grant_id)
                    {
                        return Err("Peer credential expired or revoked.".into());
                    }
                    if !session.replay.allows(sequence) {
                        return Err("Replayed secure packet.".into());
                    }
                    let aad = record_aad(&session.recv_aad_prefix, sequence);
                    let plaintext = session
                        .recv_key
                        .open_in_place(
                            compute_nonce(&session.recv_iv, sequence),
                            Aad::from(&aad),
                            &mut ciphertext,
                        )
                        .map_err(|_| "Secure record authentication failed.")?;
                    let payload = SecureRecordPayload::decode(&*plaintext)
                        .map_err(|_| "Invalid secure record payload.")?;
                    (session.grant_id.clone(), payload)
                };
                if !payload.credential.is_empty() {
                    let (updated_id, _) =
                        self.state_id_with_options(&payload.credential, true, Some(&grant_id))?;
                    if updated_id != grant_id {
                        return Err("Secure session credential mismatch.".into());
                    }
                    if self.credentials[&grant_id].token == payload.credential
                        && let Some(session) = self.sessions.get_mut(&sid)
                    {
                        session.sent_token = payload.credential;
                        session.token_retry_at = 0;
                    }
                } else {
                    let previous_expires_at = self.credentials[&grant_id].previous_expires_at;
                    if previous_expires_at > 0
                        && now > previous_expires_at
                        && let Some(session) = self.sessions.get_mut(&sid)
                    {
                        session.token_retry_at = 0;
                    }
                }
                if payload.envelope.is_empty() {
                    let was_confirmed = self.sessions.get(&sid).is_some_and(|s| s.confirmed);
                    if let Some(session) = self.sessions.get_mut(&sid) {
                        session.replay.accept(sequence);
                    }
                    if !was_confirmed {
                        self.confirm_session(&grant_id, sid, None, None);
                    }
                    return Ok((
                        None,
                        VerifiedCredential {
                            id: grant_id,
                            metadata: None,
                        },
                    ));
                }
                let mut decoder = EnvelopeDecoder::default();
                let mut envelopes = decoder.push(&payload.envelope)?;
                if envelopes.len() != 1 || !decoder.is_empty() {
                    return Err("Invalid secure inner envelope.".into());
                }
                let e = envelopes.remove(0);
                if e.source.host != outer.source.host || e.dest.host != self.host {
                    return Err("Secure envelope address mismatch.".into());
                }
                let info = packet_info(&e)?;
                self.validate(&e, &grant_id, &info)?;
                let was_confirmed = self.sessions.get(&sid).is_some_and(|s| s.confirmed);
                if let Some(session) = self.sessions.get_mut(&sid) {
                    session.replay.accept(sequence);
                }
                if !was_confirmed {
                    self.confirm_session(&grant_id, sid, None, None);
                }
                self.commit(&e, &grant_id, info);
                let metadata = match &e.packet {
                    Packet::Stream(StreamPacket::Open { .. }) => {
                        self.credentials[&grant_id].claims.metadata.clone()
                    }
                    _ => None,
                };
                Ok((
                    Some(e),
                    VerifiedCredential {
                        id: grant_id,
                        metadata,
                    },
                ))
            }
            SecureBody::Init {
                session_id,
                sender_key,
                encapsulated_key,
                ciphertext,
            } => {
                let sid: SessionId = session_id
                    .try_into()
                    .map_err(|_| "Invalid secure session id.")?;
                if self.seen_sessions.contains_key(&sid) || self.sessions.contains_key(&sid) {
                    return Err("Replayed secure packet.".into());
                }
                if self.seen_sessions.len() >= self.max_seen_sessions {
                    return Err("Too many active secure sessions.".into());
                }
                let sender =
                    PublicKey::from_bytes(&sender_key).map_err(|_| "Invalid sender key.")?;
                let enc = <DhKem as Kem>::EncappedKey::from_bytes(&encapsulated_key)
                    .map_err(|_| "Invalid encapsulated key.")?;
                let hpke_info = tagged_context(
                    SESSION_INFO_DOMAIN,
                    &outer.source.host,
                    &outer.dest.host,
                    &sid,
                )?;
                let mut ctx = setup_receiver::<AesGcm256, HkdfSha256, DhKem>(
                    &OpModeR::Auth(sender),
                    &self.identity.0,
                    &enc,
                    &hpke_info,
                )
                .map_err(|_| "Secure session setup failed.")?;
                let aad =
                    tagged_context(INIT_AAD_DOMAIN, &outer.source.host, &outer.dest.host, &sid)?;
                let plaintext = ctx
                    .open(&ciphertext, &aad)
                    .map_err(|_| "Secure envelope authentication failed.")?;
                let payload = SecureInitPayload::decode(plaintext.as_slice())
                    .map_err(|_| "Invalid secure init payload.")?;
                let (grant_id, token_expires_at) = self.state_id(&payload.credential)?;
                if self.grant_seen_count(&grant_id) >= self.max_inits_per_grant {
                    return Err("Too many secure sessions for grant.".into());
                }
                {
                    let state = &self.credentials[&grant_id];
                    let (_, key, host) = state.claims.endpoints(&self.host)?;
                    if host != outer.source.host || key != URL_SAFE_NO_PAD.encode(&sender_key) {
                        return Err("Secure sender identity mismatch.".into());
                    }
                }
                let mut decoder = EnvelopeDecoder::default();
                let mut envelopes = decoder.push(&payload.envelope)?;
                if envelopes.len() != 1 || !decoder.is_empty() {
                    return Err("Invalid secure inner envelope.".into());
                }
                let e = envelopes.remove(0);
                if e.source.host != outer.source.host || e.dest.host != self.host {
                    return Err("Secure envelope address mismatch.".into());
                }
                let info = packet_info(&e)?;
                self.validate(&e, &grant_id, &info)?;
                let (send_key, send_iv, recv_key, recv_iv) =
                    derive_session_keys(|label, out| ctx.export(label, out), false)?;
                let send_aad_prefix =
                    tagged_context(RECORD_AAD_DOMAIN, &self.host, &outer.source.host, &sid)?;
                let recv_aad_prefix =
                    tagged_context(RECORD_AAD_DOMAIN, &outer.source.host, &self.host, &sid)?;
                self.next_session_seq += 1;
                let session = SessionState {
                    grant_id: grant_id.clone(),
                    peer_host: outer.source.host.clone(),
                    created_seq: self.next_session_seq,
                    send_key,
                    send_iv,
                    recv_key,
                    recv_iv,
                    send_aad_prefix,
                    recv_aad_prefix,
                    confirmed: true,
                    sent_token: payload.credential,
                    token_retry_at: 0,
                    send_seq: 0,
                    replay: ReplayWindow::default(),
                };
                self.confirm_session(&grant_id, sid, Some(session), Some(token_expires_at));
                self.commit(&e, &grant_id, info);
                let metadata = match &e.packet {
                    Packet::Stream(StreamPacket::Open { .. }) => {
                        self.credentials[&grant_id].claims.metadata.clone()
                    }
                    _ => None,
                };
                Ok((
                    Some(e),
                    VerifiedCredential {
                        id: grant_id,
                        metadata,
                    },
                ))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ring::signature::{ECDSA_P256_SHA256_FIXED_SIGNING, EcdsaKeyPair, KeyPair};
    use serde_json::json;

    #[test]
    fn secure_envelope_typescript_interop() {
        let fixture: Value = serde_json::from_str(include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../packages/shared/test/unit/transport/fixtures/secure-envelope.json"
        )))
        .unwrap();
        let mut peer = SecurePeer::new("rust".into());
        peer.identity = DhKem::derive_keypair(&[2; 32]);
        peer.set_authority(fixture["authorityKey"].as_str().unwrap())
            .unwrap();
        let init_bytes = URL_SAFE_NO_PAD
            .decode(fixture["typescriptInitEnvelope"].as_str().unwrap())
            .unwrap();
        let mut decoded = EnvelopeDecoder::default().push(&init_bytes).unwrap();
        let (opened, _) = peer.open(decoded.remove(0)).unwrap();
        assert!(
            matches!(opened.unwrap().packet, Packet::Stream(StreamPacket::Open { id, name, message: Some(message) }) if
            id == "interop" && name == "pull" && message["artifactId"] == "fixture")
        );

        let reply = Envelope {
            source: Address {
                host: "rust".into(),
                port: "artifact".into(),
            },
            dest: Address {
                host: "typescript".into(),
                port: "artifact".into(),
            },
            packet: Packet::Stream(StreamPacket::Data {
                id: "interop".into(),
                seq: 1,
                message: None,
                bytes: Some(vec![0, 1, 255]),
            }),
        };
        let sealed = peer.seal(reply).unwrap();
        assert!(matches!(
            sealed.packet,
            Packet::Secure(SecurePacket {
                body: SecureBody::Record { sequence: 1, .. },
                ..
            })
        ));
        assert_eq!(
            URL_SAFE_NO_PAD.encode(encode(&sealed).unwrap()),
            fixture["rustRecordEnvelope"].as_str().unwrap()
        );

        let record_bytes = URL_SAFE_NO_PAD
            .decode(fixture["typescriptRecordEnvelope"].as_str().unwrap())
            .unwrap();
        let mut decoded_record = EnvelopeDecoder::default().push(&record_bytes).unwrap();
        let (opened_record, _) = peer.open(decoded_record.remove(0)).unwrap();
        assert!(
            matches!(opened_record.unwrap().packet, Packet::Stream(StreamPacket::Data { id, seq: 1, bytes: Some(bytes), .. }) if
            id == "interop" && bytes == vec![9, 8, 7])
        );
    }

    #[test]
    fn secure_envelope_roundtrip_replay_scope_and_revocation() {
        let rng = SystemRandom::new();
        let doc = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &rng).unwrap();
        let signer =
            EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, doc.as_ref(), &rng).unwrap();
        let authority = URL_SAFE_NO_PAD.encode(signer.public_key().as_ref());
        let mut a = SecurePeer::new("a".into());
        let mut b = SecurePeer::new("b".into());
        a.set_authority(&authority).unwrap();
        b.set_authority(&authority).unwrap();
        let mut claims = json!({
            "grantId": "g", "initiatorHost": "a", "targetHost": "b",
            "initiatorKey": a.public_key(), "targetKey": b.public_key(),
            "allowedPorts": ["terminal"], "expiresAt": now_epoch_ms() + 60_000,
            "metadata": {"terminalScope": {"terminalId": "t", "generation": 1,
                "seqOffset": 4, "allowTakeover": false}}
        });
        let issue = |claims: &Value| {
            let signed = format!(
                "{}.{}",
                URL_SAFE_NO_PAD.encode(HEADER),
                URL_SAFE_NO_PAD.encode(serde_json::to_vec(claims).unwrap())
            );
            let signature = signer.sign(&rng, signed.as_bytes()).unwrap();
            format!("{}.{}", signed, URL_SAFE_NO_PAD.encode(signature.as_ref()))
        };
        let token = issue(&claims);
        a.install(&token).unwrap();
        let addr = |host: &str| Address {
            host: host.into(),
            port: "terminal".into(),
        };
        let request = |id: &str, terminal: &str| Envelope {
            source: addr("a"),
            dest: addr("b"),
            packet: Packet::Stream(StreamPacket::Open {
                id: id.into(),
                name: "attach".into(),
                message: Some(json!({"terminalId": terminal, "generation": 1, "seqOffset": 4})),
            }),
        };
        assert!(a.seal(request("bad", "other")).is_err());
        let outer = a.seal(request("s", "t")).unwrap();
        assert_eq!(outer.dest.port, SECURE_PORT);
        assert!(matches!(
            outer.packet,
            Packet::Secure(SecurePacket {
                body: SecureBody::Init { .. },
                ..
            })
        ));
        let encoded = encode(&outer).unwrap();
        let decoded = EnvelopeDecoder::default()
            .push(&encoded)
            .unwrap()
            .pop()
            .unwrap();
        let (opened, credential) = b.open(decoded).unwrap();
        assert_eq!(opened.unwrap().source, addr("a"));
        assert_eq!(
            credential.metadata.unwrap()["terminalScope"],
            claims["metadata"]["terminalScope"]
        );

        // Renew on sender only: next symmetric record propagates the renewed lease seamlessly.
        claims["expiresAt"] = json!(now_epoch_ms() + 120_000);
        let renewed = issue(&claims);
        a.install(&renewed).unwrap();
        assert!(b.open(outer).is_err());

        let mut changed = claims.clone();
        changed["allowedPorts"] = json!(["core"]);
        changed["expiresAt"] = json!(now_epoch_ms() + 180_000);
        assert!(a.install(&issue(&changed)).is_err());

        // Bidirectional symmetric records + out-of-order acceptance + replay rejection.
        let r1 = b
            .seal(Envelope {
                source: addr("b"),
                dest: addr("a"),
                packet: Packet::Stream(StreamPacket::Data {
                    id: "s".into(),
                    seq: 1,
                    message: None,
                    bytes: Some(vec![0, 1, 255]),
                }),
            })
            .unwrap();
        assert!(matches!(
            r1.packet,
            Packet::Secure(SecurePacket {
                body: SecureBody::Record { sequence: 1, .. },
                ..
            })
        ));
        let r2 = b
            .seal(Envelope {
                source: addr("b"),
                dest: addr("a"),
                packet: Packet::Stream(StreamPacket::Data {
                    id: "s".into(),
                    seq: 2,
                    message: None,
                    bytes: Some(vec![4, 5, 6]),
                }),
            })
            .unwrap();
        let (opened_r2, _) = a.open(r2.clone()).unwrap();
        assert!(
            matches!(opened_r2.unwrap().packet, Packet::Stream(StreamPacket::Data { bytes: Some(bytes), .. }) if bytes == vec![4, 5, 6])
        );
        let (opened_r1, _) = a.open(r1.clone()).unwrap();
        assert!(
            matches!(opened_r1.unwrap().packet, Packet::Stream(StreamPacket::Data { bytes: Some(bytes), .. }) if bytes == vec![0, 1, 255])
        );
        assert!(a.open(r1).is_err());
        assert!(a.open(r2).is_err());

        // Propagate renewed token inside record from a -> b, and verify automatic rekeying.
        a.set_max_session_packets_for_test(2);
        let d1 = a
            .seal(Envelope {
                source: addr("a"),
                dest: addr("b"),
                packet: Packet::Stream(StreamPacket::Data {
                    id: "s".into(),
                    seq: 1,
                    message: None,
                    bytes: Some(vec![1]),
                }),
            })
            .unwrap();
        assert!(matches!(
            d1.packet,
            Packet::Secure(SecurePacket {
                body: SecureBody::Record { sequence: 1, .. },
                ..
            })
        ));
        b.open(d1).unwrap();
        assert_eq!(
            b.credentials["g"].claims.expires_at,
            claims["expiresAt"].as_u64().unwrap()
        );

        let d2 = a
            .seal(Envelope {
                source: addr("a"),
                dest: addr("b"),
                packet: Packet::Stream(StreamPacket::Data {
                    id: "s".into(),
                    seq: 2,
                    message: None,
                    bytes: Some(vec![2]),
                }),
            })
            .unwrap();
        assert!(matches!(
            d2.packet,
            Packet::Secure(SecurePacket {
                body: SecureBody::Record { sequence: 2, .. },
                ..
            })
        ));
        // 3rd packet exceeds max_session_packets=2, triggering automatic HPKE rekey.
        let d3 = a
            .seal(Envelope {
                source: addr("a"),
                dest: addr("b"),
                packet: Packet::Stream(StreamPacket::Data {
                    id: "s".into(),
                    seq: 3,
                    message: None,
                    bytes: Some(vec![3]),
                }),
            })
            .unwrap();
        assert!(matches!(
            d3.packet,
            Packet::Secure(SecurePacket {
                body: SecureBody::Init { .. },
                ..
            })
        ));
        // Deliver d3 before d2 to verify old and new sessions coexist across rekey.
        b.open(d3).unwrap();
        b.open(d2).unwrap();

        b.revoke("g", None);
        assert_eq!(b.take_invalidated().len(), 1);
        assert!(b.open(a.seal(request("next", "t")).unwrap()).is_err());
        assert!(b.install(&renewed).is_err());
    }

    #[test]
    fn secure_peer_bounds_init_count_and_retries_dropped_renewal_record() {
        let rng = SystemRandom::new();
        let doc = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &rng).unwrap();
        let signer =
            EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, doc.as_ref(), &rng).unwrap();
        let authority = URL_SAFE_NO_PAD.encode(signer.public_key().as_ref());
        let issue = |claims: &Value| {
            let signed = format!(
                "{}.{}",
                URL_SAFE_NO_PAD.encode(HEADER),
                URL_SAFE_NO_PAD.encode(serde_json::to_vec(claims).unwrap())
            );
            let signature = signer.sign(&rng, signed.as_bytes()).unwrap();
            format!("{}.{}", signed, URL_SAFE_NO_PAD.encode(signature.as_ref()))
        };
        let addr = |host: &str| Address {
            host: host.into(),
            port: "artifact".into(),
        };
        let open = Envelope {
            source: addr("a"),
            dest: addr("b"),
            packet: Packet::Stream(StreamPacket::Open {
                id: "s1".into(),
                name: "pull".into(),
                message: None,
            }),
        };

        // 1. Dropped record carrying renewedToken retries on a later record.
        let mut a = SecurePeer::new("a".into());
        let mut b = SecurePeer::new("b".into());
        a.set_authority(&authority).unwrap();
        b.set_authority(&authority).unwrap();
        a.set_renewal_retry_ms_for_test(5);
        let base_exp = now_epoch_ms() + 60_000;
        let mut claims = json!({
            "grantId": "g-retry", "initiatorHost": "a", "targetHost": "b",
            "initiatorKey": a.public_key(), "targetKey": b.public_key(),
            "allowedPorts": ["artifact"], "expiresAt": base_exp
        });
        let tok = issue(&claims);
        a.install(&tok).unwrap();
        b.install(&tok).unwrap();
        b.open(a.seal(open.clone()).unwrap()).unwrap();
        let reply = b
            .seal(Envelope {
                source: addr("b"),
                dest: addr("a"),
                packet: Packet::Stream(StreamPacket::Data {
                    id: "s1".into(),
                    seq: 1,
                    message: None,
                    bytes: Some(vec![1]),
                }),
            })
            .unwrap();
        a.open(reply).unwrap();

        let new_exp = base_exp + 180_000;
        claims["expiresAt"] = json!(new_exp);
        a.install(&issue(&claims)).unwrap();
        // Drop the first record carrying the renewed token.
        let _dropped = a
            .seal(Envelope {
                source: addr("a"),
                dest: addr("b"),
                packet: Packet::Stream(StreamPacket::Data {
                    id: "s1".into(),
                    seq: 1,
                    message: None,
                    bytes: Some(vec![2]),
                }),
            })
            .unwrap();
        std::thread::sleep(std::time::Duration::from_millis(10));
        let retried = a
            .seal(Envelope {
                source: addr("a"),
                dest: addr("b"),
                packet: Packet::Stream(StreamPacket::Data {
                    id: "s1".into(),
                    seq: 2,
                    message: None,
                    bytes: Some(vec![3]),
                }),
            })
            .unwrap();
        b.open(retried).unwrap();
        assert_eq!(b.credentials["g-retry"].claims.expires_at, new_exp);

        // 2. Per-grant and global Init caps reject excessive Init floods.
        let mut c = SecurePeer::new("a".into());
        let mut d = SecurePeer::new("b".into());
        c.set_authority(&authority).unwrap();
        d.set_authority(&authority).unwrap();
        c.set_max_session_packets_for_test(1);
        d.set_init_limits_for_test(2, 2);
        let cap_claims = json!({
            "grantId": "g-cap", "initiatorHost": "a", "targetHost": "b",
            "initiatorKey": c.public_key(), "targetKey": d.public_key(),
            "allowedPorts": ["artifact"], "expiresAt": base_exp
        });
        let cap_tok = issue(&cap_claims);
        c.install(&cap_tok).unwrap();
        d.install(&cap_tok).unwrap();
        d.open(c.seal(open).unwrap()).unwrap();
        c.open(
            d.seal(Envelope {
                source: addr("b"),
                dest: addr("a"),
                packet: Packet::Stream(StreamPacket::Data {
                    id: "s1".into(),
                    seq: 1,
                    message: None,
                    bytes: Some(vec![1]),
                }),
            })
            .unwrap(),
        )
        .unwrap();
        d.open(
            c.seal(Envelope {
                source: addr("a"),
                dest: addr("b"),
                packet: Packet::Stream(StreamPacket::Data {
                    id: "s1".into(),
                    seq: 1,
                    message: None,
                    bytes: Some(vec![1]),
                }),
            })
            .unwrap(),
        )
        .unwrap();
        let init2 = c
            .seal(Envelope {
                source: addr("a"),
                dest: addr("b"),
                packet: Packet::Stream(StreamPacket::Data {
                    id: "s1".into(),
                    seq: 2,
                    message: None,
                    bytes: Some(vec![2]),
                }),
            })
            .unwrap();
        assert!(matches!(
            init2.packet,
            Packet::Secure(SecurePacket {
                body: SecureBody::Init { .. },
                ..
            })
        ));
        d.open(init2).unwrap();
        c.open(
            d.seal(Envelope {
                source: addr("b"),
                dest: addr("a"),
                packet: Packet::Stream(StreamPacket::Data {
                    id: "s1".into(),
                    seq: 2,
                    message: None,
                    bytes: Some(vec![2]),
                }),
            })
            .unwrap(),
        )
        .unwrap();
        d.open(
            c.seal(Envelope {
                source: addr("a"),
                dest: addr("b"),
                packet: Packet::Stream(StreamPacket::Data {
                    id: "s1".into(),
                    seq: 3,
                    message: None,
                    bytes: Some(vec![3]),
                }),
            })
            .unwrap(),
        )
        .unwrap();
        let init3 = c
            .seal(Envelope {
                source: addr("a"),
                dest: addr("b"),
                packet: Packet::Stream(StreamPacket::Data {
                    id: "s1".into(),
                    seq: 4,
                    message: None,
                    bytes: Some(vec![4]),
                }),
            })
            .unwrap();
        assert!(matches!(
            init3.packet,
            Packet::Secure(SecurePacket {
                body: SecureBody::Init { .. },
                ..
            })
        ));
        assert!(d.open(init3).unwrap_err().contains("Too many"));
    }

    #[test]
    fn secure_peer_avoids_init_blackhole_confirms_via_ack_and_rolls_back() {
        let rng = SystemRandom::new();
        let doc = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &rng).unwrap();
        let signer =
            EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, doc.as_ref(), &rng).unwrap();
        let authority = URL_SAFE_NO_PAD.encode(signer.public_key().as_ref());
        let issue = |claims: &Value| {
            let signed = format!(
                "{}.{}",
                URL_SAFE_NO_PAD.encode(HEADER),
                URL_SAFE_NO_PAD.encode(serde_json::to_vec(claims).unwrap())
            );
            let signature = signer.sign(&rng, signed.as_bytes()).unwrap();
            format!("{}.{}", signed, URL_SAFE_NO_PAD.encode(signature.as_ref()))
        };

        let mut a = SecurePeer::new("a".into());
        let mut b = SecurePeer::new("b".into());
        a.set_authority(&authority).unwrap();
        b.set_authority(&authority).unwrap();
        let claims = json!({
            "grantId": "g-rel", "initiatorHost": "a", "targetHost": "b",
            "initiatorKey": a.public_key(), "targetKey": b.public_key(),
            "allowedPorts": ["artifact"], "expiresAt": now_epoch_ms() + 60_000
        });
        let tok = issue(&claims);
        a.install(&tok).unwrap();
        b.install(&tok).unwrap();
        let req = |id: &str| Envelope {
            source: Address {
                host: "a".into(),
                port: "artifact".into(),
            },
            dest: Address {
                host: "b".into(),
                port: "artifact".into(),
            },
            packet: Packet::Rpc(RpcPacket::Request {
                id: id.into(),
                method: "artifact.stat".into(),
                message: None,
            }),
        };

        // 1. Rollback cleans up failed Init and initial conversation key.
        let r_fail = req("r-fail");
        let failed = a.seal(r_fail.clone()).unwrap();
        a.rollback_send(&failed, Some(&r_fail));
        let lost = a.seal(r_fail).unwrap();
        assert!(matches!(
            lost.packet,
            Packet::Secure(SecurePacket {
                body: SecureBody::Init { .. },
                ..
            })
        ));

        // 2. Even if `lost` is dropped on the wire, subsequent pipelined packets
        // emit self-contained Inits (never doomed Records).
        let r2 = a.seal(req("r-2")).unwrap();
        let r3 = a.seal(req("r-3")).unwrap();
        let r2_sid = match &r2.packet {
            Packet::Secure(SecurePacket {
                body: SecureBody::Init { session_id, .. },
                ..
            }) => session_id.clone(),
            _ => panic!("expected init"),
        };
        assert!(matches!(
            r3.packet,
            Packet::Secure(SecurePacket {
                body: SecureBody::Init { .. },
                ..
            })
        ));

        // 3. Out-of-order delivery before confirmation opens cleanly.
        assert!(b.open(r3).unwrap().0.is_some());
        assert!(b.open(r2).unwrap().0.is_some());

        // 4. Empty-envelope Ack confirms session into Record mode without app reply.
        let ack = b.seal_ack(&r2_sid).unwrap().expect("ack");
        assert!(a.open(ack.clone()).unwrap().0.is_none());
        assert!(a.open(ack).is_err());

        let r4 = a.seal(req("r-4")).unwrap();
        assert!(
            matches!(&r4.packet, Packet::Secure(SecurePacket { body: SecureBody::Record { session_id, .. }, .. }) if *session_id == r2_sid)
        );
        assert!(b.open(r4).unwrap().0.is_some());
    }

    #[test]
    fn secure_peer_no_renewal_spin_accepts_negative_seq_offset_and_pipelines_six_inits() {
        let rng = SystemRandom::new();
        let doc = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &rng).unwrap();
        let signer =
            EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, doc.as_ref(), &rng).unwrap();
        let authority = URL_SAFE_NO_PAD.encode(signer.public_key().as_ref());
        let issue = |claims: &Value| {
            let signed = format!(
                "{}.{}",
                URL_SAFE_NO_PAD.encode(HEADER),
                URL_SAFE_NO_PAD.encode(serde_json::to_vec(claims).unwrap())
            );
            let signature = signer.sign(&rng, signed.as_bytes()).unwrap();
            format!("{}.{}", signed, URL_SAFE_NO_PAD.encode(signature.as_ref()))
        };

        // 1. Negative terminalScope.seqOffset is permitted (matches TS SecurePeer & session.rs).
        let mut a = SecurePeer::new("a".into());
        let mut b = SecurePeer::new("b".into());
        a.set_authority(&authority).unwrap();
        b.set_authority(&authority).unwrap();
        let initial_exp = now_epoch_ms() + 30;
        let mut term_claims = json!({
            "grantId": "g-neg", "initiatorHost": "a", "targetHost": "b",
            "initiatorKey": a.public_key(), "targetKey": b.public_key(),
            "allowedPorts": ["terminal"], "expiresAt": initial_exp,
            "metadata": {"terminalScope": {"terminalId": "t1", "generation": 1,
                "seqOffset": -42, "allowTakeover": true}}
        });
        let tok = issue(&term_claims);
        a.install(&tok).unwrap();
        b.install(&tok).unwrap();
        let attach = Envelope {
            source: Address {
                host: "a".into(),
                port: "terminal".into(),
            },
            dest: Address {
                host: "b".into(),
                port: "terminal".into(),
            },
            packet: Packet::Stream(StreamPacket::Open {
                id: "s-neg".into(),
                name: "attach".into(),
                message: Some(
                    json!({"terminalId": "t1", "generation": 1, "seqOffset": -42, "takeover": true}),
                ),
            }),
        };
        let sealed = a.seal(attach).unwrap();
        assert!(b.open(sealed).unwrap().0.is_some());

        // 2. After renewing past initial_exp, next_expiry() uses renewed expiry (not stale seen_sessions).
        let renewed_exp = now_epoch_ms() + 120_000;
        term_claims["expiresAt"] = json!(renewed_exp);
        let renewed_tok = issue(&term_claims);
        a.install(&renewed_tok).unwrap();
        b.install(&renewed_tok).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(40));
        assert_eq!(b.next_expiry(), Some(renewed_exp));

        // 3. >4 pipelined Inits + out-of-order Ack keeps newest confirmed active_session.
        let mut c = SecurePeer::new("a".into());
        let mut d = SecurePeer::new("b".into());
        c.set_authority(&authority).unwrap();
        d.set_authority(&authority).unwrap();
        let pipe_claims = json!({
            "grantId": "g-pipe", "initiatorHost": "a", "targetHost": "b",
            "initiatorKey": c.public_key(), "targetKey": d.public_key(),
            "allowedPorts": ["artifact"], "expiresAt": now_epoch_ms() + 60_000
        });
        let pipe_tok = issue(&pipe_claims);
        c.install(&pipe_tok).unwrap();
        d.install(&pipe_tok).unwrap();
        let req = |id: &str| Envelope {
            source: Address {
                host: "a".into(),
                port: "artifact".into(),
            },
            dest: Address {
                host: "b".into(),
                port: "artifact".into(),
            },
            packet: Packet::Rpc(RpcPacket::Request {
                id: id.into(),
                method: "artifact.stat".into(),
                message: None,
            }),
        };
        let mut sids = Vec::new();
        let mut acks = Vec::new();
        for i in 1..=6 {
            let init = c.seal(req(&format!("p-{i}"))).unwrap();
            let sid = match &init.packet {
                Packet::Secure(SecurePacket {
                    body: SecureBody::Init { session_id, .. },
                    ..
                }) => session_id.clone(),
                _ => panic!("expected init"),
            };
            assert!(d.open(init).unwrap().0.is_some());
            acks.push(d.seal_ack(&sid).unwrap().expect("ack"));
            sids.push(sid);
        }
        // Deliver newest Ack (6th) before oldest Ack (1st).
        assert!(c.open(acks[5].clone()).unwrap().0.is_none());
        assert!(c.open(acks[0].clone()).unwrap().0.is_none());
        let next = c.seal(req("p-after")).unwrap();
        assert!(
            matches!(&next.packet, Packet::Secure(SecurePacket { body: SecureBody::Record { session_id, .. }, .. }) if *session_id == sids[5])
        );
        assert!(d.open(next).unwrap().0.is_some());
    }
}

#[cfg(test)]
mod benchmark;

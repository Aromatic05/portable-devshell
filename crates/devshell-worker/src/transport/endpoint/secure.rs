//! End-to-end secure envelopes. HPKE Auth (RFC 9180) authenticates the
//! sender's key; Control's ES256 credential binds keys to hosts and grants.
use std::collections::{HashMap, HashSet};

use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use hpke::{
    Deserializable, Kem, OpModeR, OpModeS, Serializable,
    aead::AesGcm128, kdf::HkdfSha256, kem::X25519HkdfSha256 as DhKem,
    single_shot_open, single_shot_seal,
};
use prost::Message;
use ring::signature::{ECDSA_P256_SHA256_FIXED, UnparsedPublicKey};
use serde::Deserialize;
use serde_json::Value;

use crate::transport::envelope::{Address, Envelope, EnvelopeDecoder, encode};
use crate::transport::packet::{Packet, RpcPacket, SecurePacket, StreamPacket};
use crate::transport::wire::generated::SecurePayload;
use super::peer::now_epoch_ms;

pub const SECURE_PORT: &str = "secure";
const INFO: &[u8] = b"devshell-secure-envelope-v1";
const HEADER: &[u8] = br#"{"alg":"ES256","typ":"devshell-peer-v1"}"#;
const REPLAY_WINDOW: u64 = 1024;
const MAX_SEQUENCE: u64 = (1u64 << 53) - 1;
type PublicKey = <DhKem as Kem>::PublicKey;
type PrivateKey = <DhKem as Kem>::PrivateKey;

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
        if e.source.host != self.initiator_host || e.dest.host != self.target_host
            || !self.allowed_ports.contains(&e.dest.port)
        {
            return false;
        }
        let Some(scope) = self.metadata.as_ref().and_then(|m| m.get("terminalScope")) else {
            return true;
        };
        if scope.get("terminalId").and_then(Value::as_str).is_none()
            || scope.get("generation").and_then(Value::as_u64).is_none()
            || scope.get("seqOffset").and_then(Value::as_u64).is_none()
            || scope.get("allowTakeover").and_then(Value::as_bool).is_none()
        {
            return false;
        }
        matches!(&e.packet, Packet::Stream(StreamPacket::Open {name, message: Some(message), ..})
            if e.dest.port == "terminal" && name == "attach"
            && message.get("terminalId") == scope.get("terminalId")
            && message.get("generation") == scope.get("generation")
            && message.get("seqOffset") == scope.get("seqOffset")
            && (message.get("takeover").and_then(Value::as_bool) != Some(true)
                || scope.get("allowTakeover").and_then(Value::as_bool) == Some(true)))
    }


}

fn decode_key(value: &str, len: usize) -> Result<Vec<u8>, String> {
    let bytes = URL_SAFE_NO_PAD.decode(value).map_err(|_| "Invalid credential key.")?;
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
    let c: Credential = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(payload)
        .map_err(|_| "Invalid credential payload.")?).map_err(|_| "Invalid credential payload.")?;
    if c.grant_id.is_empty() || c.initiator_host.is_empty() || c.target_host.is_empty()
        || c.initiator_host == c.target_host || c.initiator_host == "*" || c.target_host == "*"
        || c.allowed_ports.is_empty()
        || c.allowed_ports.iter().any(|p| p.is_empty() || p == "peer" || p == SECURE_PORT)
        || c.expires_at <= now_epoch_ms() || c.expires_at > MAX_SEQUENCE
        || c.metadata.as_ref().is_some_and(|m| !m.is_object())
    {
        return Err("Invalid or expired peer credential.".into());
    }
    decode_key(&c.initiator_key, 32)?;
    decode_key(&c.target_key, 32)?;
    Ok(c)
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
                StreamPacket::Close { id, .. } | StreamPacket::Cancel { id, .. } => (id, false, true),
                StreamPacket::Data { id, .. } | StreamPacket::Fin { id } => (id, false, false),
            };
            ("stream", id, initial, final_packet, None)
        }
        Packet::Event(_) => return Ok(PacketInfo { key: None, initial: true, final_packet: true, rpc_cancel: None }),
        Packet::Secure(_) => return Err("Nested secure packet.".into()),
    };
    if id.is_empty() {
        return Err("Secure packet id is missing.".into());
    }
    let (first, second) = if e.source.host < e.dest.host { (&e.source, &e.dest) } else { (&e.dest, &e.source) };
    Ok(PacketInfo {
        key: Some(ConversationKey { first: first.clone(), second: second.clone(), protocol, id: id.clone() }),
        initial, final_packet, rpc_cancel,
    })
}

struct CredentialState {
    claims: Credential,
    token: String,
    peer_key: PublicKey,
    sequence: u64,
    highest: u64,
    received: HashSet<u64>,
}

pub struct SecurePeer {
    host: String,
    identity: (PrivateKey, PublicKey),
    authority: Option<Vec<u8>>,
    credentials: HashMap<String, CredentialState>,
    tokens: HashMap<String, String>,
    conversations: HashMap<ConversationKey, Conversation>,
    revoked: HashMap<String, u64>,
    invalidated: Vec<(ConversationKey, Conversation)>,
}

impl SecurePeer {
    pub fn new(host: String) -> Self {
        Self {
            host, identity: DhKem::gen_keypair(), authority: None,
            credentials: HashMap::new(), tokens: HashMap::new(), conversations: HashMap::new(), revoked: HashMap::new(), invalidated: Vec::new(),
        }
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
            self.invalidated.extend(self.conversations.drain());
            self.revoked.clear();
        }
        Ok(())
    }

    pub fn install(&mut self, token: &str) -> Result<(), String> {
        self.state_id(token).map(|_| ())
    }

    fn state_id(&mut self, token: &str) -> Result<String, String> {
        self.prune();
        if let Some(id) = self.tokens.get(token) {
            return Ok(id.clone());
        }
        let c = verify(token, self.authority.as_deref().ok_or("No trusted peer authority.")?)?;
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
                self.tokens.remove(&existing.token);
                existing.claims = c;
                existing.token = token.into();
                self.tokens.insert(token.into(), id.clone());
            }
            return Ok(id);
        }
        let peer_key = PublicKey::from_bytes(&decode_key(peer_key, 32)?).map_err(|_| "Invalid peer key.")?;
        self.credentials.insert(id.clone(), CredentialState {
            claims: c, token: token.into(), peer_key, sequence: 0, highest: 0, received: HashSet::new(),
        });
        self.tokens.insert(token.into(), id.clone());
        Ok(id)
    }

    pub fn revoke(&mut self, grant_id: &str, expires_at: Option<u64>) {
        let known = self.credentials.get(grant_id).map(|s| s.claims.expires_at);
        let deadline = self.revoked.get(grant_id).copied().unwrap_or(0)
            .max(known.unwrap_or(0)).max(expires_at.or(known).unwrap_or(u64::MAX));
        self.revoked.insert(grant_id.into(), deadline);
        self.prune();
    }

    fn prune(&mut self) {
        let now = now_epoch_ms();
        self.revoked.retain(|_, expires_at| *expires_at > now);
        self.credentials.retain(|_, s| s.claims.expires_at > now && !self.revoked.contains_key(&s.claims.grant_id));
        self.tokens.retain(|_, id| self.credentials.contains_key(id));
        let expired: Vec<_> = self.conversations.iter()
            .filter(|(_, c)| !self.credentials.contains_key(&c.grant_id))
            .map(|(key, _)| key.clone()).collect();
        for key in expired {
            if let Some(conversation) = self.conversations.remove(&key) {
                self.invalidated.push((key, conversation));
            }
        }
    }

    pub(super) fn take_invalidated(&mut self) -> Vec<(ConversationKey, Conversation)> {
        self.prune();
        std::mem::take(&mut self.invalidated)
    }

    pub(super) fn next_expiry(&self) -> Option<u64> {
        self.credentials.values().map(|s| s.claims.expires_at)
            .chain(self.revoked.values().copied().filter(|v| *v != u64::MAX)).min()
    }

    pub(super) fn is_active(&self, id: &str) -> bool {
        self.credentials.get(id).is_some_and(|s| s.claims.expires_at > now_epoch_ms())
            && !self.revoked.contains_key(id)
    }

    fn check(&mut self, e: &Envelope, grant_id: &str, info: PacketInfo) -> Result<(), String> {
        let c = &self.credentials.get(grant_id).ok_or("Missing credential.")?.claims;
        let (_, _, peer) = c.endpoints(&self.host)?;
        if c.expires_at <= now_epoch_ms() || self.revoked.contains_key(&c.grant_id)
            || !((e.source.host == self.host && e.dest.host == peer)
                || (e.dest.host == self.host && e.source.host == peer))
        {
            return Err("Peer credential address or expiry mismatch.".into());
        }
        if info.initial {
            if !c.permits_initial(e) || info.key.as_ref().is_some_and(|k| self.conversations.contains_key(k)) {
                return Err("Peer operation is not authorized.".into());
            }
            if let Some(key) = info.key {
                self.conversations.insert(key, Conversation { grant_id: grant_id.into(), origin: e.source.host.clone() });
            }
        } else {
            let key = info.key.ok_or("Missing operation identity.")?;
            let active = self.conversations.get(&key).filter(|c| c.grant_id == grant_id)
                .ok_or("Peer packet has no matching authorized operation.")?;
            if let Some(cancel) = info.rpc_cancel {
                if (active.origin == e.source.host) != cancel {
                    return Err("Invalid RPC direction.".into());
                }
            }
            if info.final_packet {
                self.conversations.remove(&key);
            }
        }
        Ok(())
    }

    pub fn seal(&mut self, e: Envelope) -> Result<Envelope, String> {
        if e.source.host != self.host {
            return Err("Invalid local sender.".into());
        }
        self.prune();
        let info = packet_info(&e)?;
        let grant_id = if info.initial {
            self.credentials.iter().find(|(_, s)| s.claims.permits_initial(&e)).map(|(id, _)| id.clone())
        } else {
            info.key.as_ref().and_then(|k| self.conversations.get(k)).map(|c| c.grant_id.clone())
        }.ok_or("No authorized peer credential.")?;
        let state = self.credentials.get_mut(&grant_id).ok_or("Missing credential.")?;
        if state.sequence >= MAX_SEQUENCE {
            return Err("Peer sequence exhausted.".into());
        }
        state.sequence += 1;
        let plaintext = SecurePayload { credential: state.token.clone(), sequence: state.sequence, envelope: encode(&e)? }.encode_to_vec();
        let aad = serde_json::to_vec(&[&e.source.host, &e.dest.host]).map_err(|e| e.to_string())?;
        let (enc, ciphertext) = single_shot_seal::<AesGcm128, HkdfSha256, DhKem>(
            &OpModeS::Auth(self.identity.clone()), &state.peer_key, INFO, &plaintext, &aad,
        ).map_err(|_| "Secure envelope encryption failed.")?;
        self.check(&e, &grant_id, info)?;
        Ok(Envelope {
            source: Address { host: e.source.host, port: SECURE_PORT.into() },
            dest: Address { host: e.dest.host, port: SECURE_PORT.into() },
            packet: Packet::Secure(SecurePacket {
                sender_key: self.identity.1.to_bytes().to_vec(),
                encapsulated_key: enc.to_bytes().to_vec(), ciphertext, hops: 8,
            }),
        })
    }

    pub fn open(&mut self, outer: Envelope) -> Result<(Envelope, VerifiedCredential), String> {
        if outer.dest.host != self.host || outer.source.port != SECURE_PORT || outer.dest.port != SECURE_PORT {
            return Err("Secure packet is not addressed here.".into());
        }
        let Packet::Secure(packet) = outer.packet else { return Err("Expected secure packet.".into()); };
        let sender = PublicKey::from_bytes(&packet.sender_key).map_err(|_| "Invalid sender key.")?;
        let enc = <DhKem as Kem>::EncappedKey::from_bytes(&packet.encapsulated_key).map_err(|_| "Invalid encapsulated key.")?;
        let aad = serde_json::to_vec(&[&outer.source.host, &outer.dest.host]).map_err(|e| e.to_string())?;
        let plaintext = single_shot_open::<AesGcm128, HkdfSha256, DhKem>(
            &OpModeR::Auth(sender), &self.identity.0, &enc, INFO, &packet.ciphertext, &aad,
        ).map_err(|_| "Secure envelope authentication failed.")?;
        let payload = SecurePayload::decode(plaintext.as_slice()).map_err(|_| "Invalid secure payload.")?;
        let grant_id = self.state_id(&payload.credential)?;
        let state = &self.credentials[&grant_id];
        let (_, key, host) = state.claims.endpoints(&self.host)?;
        if host != outer.source.host || key != URL_SAFE_NO_PAD.encode(&packet.sender_key) {
            return Err("Secure sender identity mismatch.".into());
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
        let seq = payload.sequence;
        if seq == 0 || seq > MAX_SEQUENCE || seq <= state.highest.saturating_sub(REPLAY_WINDOW) || state.received.contains(&seq) {
            return Err("Replayed secure packet.".into());
        }
        let info = packet_info(&e)?;
        self.check(&e, &grant_id, info)?;
        let state = self.credentials.get_mut(&grant_id).ok_or("Missing credential.")?;
        state.highest = state.highest.max(seq);
        state.received.insert(seq);
        state.received.retain(|s| *s > state.highest.saturating_sub(REPLAY_WINDOW));
        // Only stream creation needs the validated resource metadata. Do not
        // clone an authorization record for each data packet or RPC reply.
        let metadata = match &e.packet {
            Packet::Stream(StreamPacket::Open { .. }) => state.claims.metadata.clone(),
            _ => None,
        };
        Ok((e, VerifiedCredential { id: grant_id, metadata }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ring::{rand::SystemRandom, signature::{EcdsaKeyPair, ECDSA_P256_SHA256_FIXED_SIGNING, KeyPair}};
    use serde_json::json;

    #[test]
    fn secure_envelope_typescript_interop() {
        let fixture: Value = serde_json::from_str(include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"), "/../../packages/shared/test/unit/transport/fixtures/secure-envelope.json"
        ))).unwrap();
        let mut peer = SecurePeer::new("rust".into());
        peer.identity = DhKem::derive_keypair(&[2; 32]);
        peer.set_authority(fixture["authorityKey"].as_str().unwrap()).unwrap();
        let bytes = URL_SAFE_NO_PAD.decode(fixture["typescriptEnvelope"].as_str().unwrap()).unwrap();
        let mut decoded = EnvelopeDecoder::default().push(&bytes).unwrap();
        let (opened, _) = peer.open(decoded.remove(0)).unwrap();
        assert!(matches!(opened.packet, Packet::Stream(StreamPacket::Open { id, name, message: Some(message) }) if
            id == "interop" && name == "pull" && message["artifactId"] == "fixture"));
        let reply = Envelope {
            source: Address { host: "rust".into(), port: "artifact".into() },
            dest: Address { host: "typescript".into(), port: "artifact".into() },
            packet: Packet::Stream(StreamPacket::Data { id: "interop".into(), seq: 1, message: None, bytes: Some(vec![0, 1, 255]) }),
        };
        let sealed = peer.seal(reply).unwrap();
        assert!(matches!(sealed.packet, Packet::Secure(_)));
    }

    #[test]
    fn secure_envelope_roundtrip_replay_scope_and_revocation() {
        let rng = SystemRandom::new();
        let doc = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &rng).unwrap();
        let signer = EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, doc.as_ref(), &rng).unwrap();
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
            let signed = format!("{}.{}", URL_SAFE_NO_PAD.encode(HEADER),
                URL_SAFE_NO_PAD.encode(serde_json::to_vec(claims).unwrap()));
            let signature = signer.sign(&rng, signed.as_bytes()).unwrap();
            format!("{}.{}", signed, URL_SAFE_NO_PAD.encode(signature.as_ref()))
        };
        let token = issue(&claims);
        a.install(&token).unwrap();
        let addr = |host: &str| Address { host: host.into(), port: "terminal".into() };
        let request = |id: &str, terminal: &str| Envelope {
            source: addr("a"), dest: addr("b"),
            packet: Packet::Stream(StreamPacket::Open { id: id.into(), name: "attach".into(),
                message: Some(json!({"terminalId": terminal, "generation": 1, "seqOffset": 4})) }),
        };
        assert!(a.seal(request("bad", "other")).is_err());
        let outer = a.seal(request("s", "t")).unwrap();
        assert_eq!(outer.dest.port, SECURE_PORT);
        let encoded = encode(&outer).unwrap();
        let decoded = EnvelopeDecoder::default().push(&encoded).unwrap().pop().unwrap();
        let (opened, credential) = b.open(decoded).unwrap();
        assert_eq!(opened.source, addr("a"));
        assert_eq!(credential.metadata.unwrap()["terminalScope"], claims["metadata"]["terminalScope"]);
        claims["expiresAt"] = json!(now_epoch_ms() + 120_000);
        let renewed = issue(&claims);
        a.install(&renewed).unwrap();
        b.install(&renewed).unwrap();
        assert!(b.open(outer).is_err());
        let mut changed = claims.clone();
        changed["allowedPorts"] = json!(["core"]);
        changed["expiresAt"] = json!(now_epoch_ms() + 180_000);
        assert!(a.install(&issue(&changed)).is_err());
        let reply = Envelope { source: addr("b"), dest: addr("a"),
            packet: Packet::Stream(StreamPacket::Data {
                id: "s".into(), seq: 1, message: None, bytes: Some(vec![0, 1, 255]),
            }) };
        let (reply, _) = a.open(b.seal(reply).unwrap()).unwrap();
        assert!(matches!(reply.packet, Packet::Stream(StreamPacket::Data { bytes: Some(bytes), .. }) if bytes == vec![0, 1, 255]));
        b.revoke("g", None);
        assert_eq!(b.take_invalidated().len(), 1);
        assert!(b.open(a.seal(request("next", "t")).unwrap()).is_err());
        assert!(b.install(&renewed).is_err());
    }
}

#[cfg(test)]
mod benchmark;

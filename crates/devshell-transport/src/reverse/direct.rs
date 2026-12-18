use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, mpsc};
use std::thread;
use std::time::{Duration, Instant};

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::crypto::{CryptoProvider, verify_tls12_signature, verify_tls13_signature};
use rustls::{
    ClientConfig, ClientConnection, DigitallySignedStruct, Error as RustlsError, SignatureScheme,
    StreamOwned,
};
use rustls_pki_types::{CertificateDer, ServerName, UnixTime};
use serde::Deserialize;
use ring::digest;
use url::Url;

use super::proxy::deadline::SocketDeadline;
use super::state::{DirectProbeCandidateResult, sanitize_endpoint};

const MAX_PROBE_CANDIDATES: usize = 6;
const MAX_PROBE_CONCURRENCY: usize = 4;
const PROBE_TIMEOUT: Duration = Duration::from_millis(1200);
const HAPPY_EYEBALLS_SETTLE: Duration = Duration::from_millis(100);
const INITIAL_DIRECT_MAX_RTT: Duration = Duration::from_millis(25);
const HYSTERESIS_MIN_IMPROVEMENT: Duration = Duration::from_millis(15);
const COOLDOWN_DURATION: Duration = Duration::from_secs(60);
const SHORT_LIVED_THRESHOLD: Duration = Duration::from_secs(30);
const MAX_BLACKLIST_DURATION: Duration = Duration::from_secs(1800);

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct DirectCandidate {
    pub(super) priority: u32,
    pub(super) probe_url: String,
    pub(super) scope: String,
    pub(super) url: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct DirectEndpointsAnnouncement {
    #[serde(default)]
    pub(super) accepts_diag: bool,
    pub(super) candidates: Vec<DirectCandidate>,
    pub(super) probe_token: String,
    pub(super) spki_sha256: String,
    #[allow(dead_code)]
    pub(super) ttl_sec: u64,
    #[allow(dead_code)]
    pub(super) version: u32,
}

#[derive(Clone, Debug)]
pub(super) struct ProbeWinner {
    pub(super) candidate: DirectCandidate,
    pub(super) rtt: Duration,
    pub(super) spki_sha256: String,
}

#[derive(Clone, Debug)]
pub(super) struct ProbeFailure {
    pub(super) stage: &'static str,
    pub(super) message: String,
}

#[derive(Clone, Debug)]
pub(super) struct ProbeReport {
    pub(super) winner: Option<ProbeWinner>,
    pub(super) results: Vec<DirectProbeCandidateResult>,
    pub(super) setup_error: Option<String>,
}

#[derive(Default)]
pub(super) struct DirectUpgradePolicy {
    last_attempt: Option<Instant>,
    blacklist: HashMap<String, (Instant, u32)>,
}

impl DirectUpgradePolicy {
    pub(super) fn in_cooldown(&self, now: Instant) -> bool {
        self.last_attempt
            .is_some_and(|at| now.saturating_duration_since(at) < COOLDOWN_DURATION)
    }

    pub(super) fn mark_attempt(&mut self, now: Instant) {
        self.last_attempt = Some(now);
    }

    pub(super) fn is_blacklisted(&self, url: &str, now: Instant) -> bool {
        self.blacklist
            .get(url)
            .is_some_and(|(until, _)| now < *until)
    }

    pub(super) fn clear_blacklist_for(&mut self, urls: &[String]) {
        for url in urls {
            self.blacklist.remove(url);
        }
    }

    pub(super) fn record_direct_disconnect(&mut self, url: &str, lifetime: Duration, now: Instant) {
        if lifetime < SHORT_LIVED_THRESHOLD {
            let strikes = self
                .blacklist
                .get(url)
                .map(|(_, count)| count.saturating_add(1))
                .unwrap_or(1);
            let penalty = match strikes {
                1 => Duration::from_secs(120),
                2 => Duration::from_secs(300),
                3 => Duration::from_secs(900),
                _ => MAX_BLACKLIST_DURATION,
            };
            self.blacklist
                .insert(url.to_string(), (now + penalty, strikes));
        } else {
            self.blacklist.remove(url);
        }
    }

    pub(super) fn should_upgrade(
        relay_rtt: Option<Duration>,
        direct_rtt: Duration,
        is_sse: bool,
    ) -> bool {
        if is_sse {
            return true;
        }
        match relay_rtt {
            Some(relay) => {
                let threshold = relay.mul_f64(0.6);
                direct_rtt <= threshold
                    && relay.saturating_sub(direct_rtt) >= HYSTERESIS_MIN_IMPROVEMENT
            }
            None => direct_rtt <= INITIAL_DIRECT_MAX_RTT,
        }
    }
}

#[derive(Debug)]
struct PinnedSpkiVerifier {
    expected_spki_sha256: Vec<u8>,
    provider: Arc<CryptoProvider>,
}

impl PinnedSpkiVerifier {
    fn new(expected_spki_b64url: &str) -> Result<Self, String> {
        let expected = URL_SAFE_NO_PAD
            .decode(expected_spki_b64url.trim())
            .map_err(|error| format!("invalid pinned spkiSha256: {error}"))?;
        if expected.len() != 32 {
            return Err("pinned spkiSha256 must decode to 32 bytes".to_string());
        }
        #[allow(deprecated)] // Intentionally use `ring` to avoid linking `aws-lc-sys`.
        let provider = Arc::new(rustls::crypto::ring::default_provider());
        Ok(Self {
            expected_spki_sha256: expected,
            provider,
        })
    }
}

impl ServerCertVerifier for PinnedSpkiVerifier {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, RustlsError> {
        let spki_der = extract_spki_der(end_entity.as_ref())
            .map_err(|_| RustlsError::InvalidCertificate(rustls::CertificateError::BadEncoding))?;
        let hash = digest::digest(&digest::SHA256, spki_der);
        if constant_time_eq(hash.as_ref(), &self.expected_spki_sha256) {
            Ok(ServerCertVerified::assertion())
        } else {
            Err(RustlsError::InvalidCertificate(
                rustls::CertificateError::UnknownIssuer,
            ))
        }
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, RustlsError> {
        verify_tls12_signature(
            message,
            cert,
            dss,
            &self.provider.signature_verification_algorithms,
        )
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, RustlsError> {
        verify_tls13_signature(
            message,
            cert,
            dss,
            &self.provider.signature_verification_algorithms,
        )
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.provider
            .signature_verification_algorithms
            .supported_schemes()
    }
}

pub(super) fn build_pinned_tls_config(
    expected_spki_sha256: &str,
) -> Result<ClientConfig, String> {
    let verifier = Arc::new(PinnedSpkiVerifier::new(expected_spki_sha256)?);
    #[allow(deprecated)] // Intentionally use `ring` to avoid linking `aws-lc-sys`.
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let config = ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|error| format!("failed to build pinned TLS config: {error}"))?
        .dangerous()
        .with_custom_certificate_verifier(verifier)
        .with_no_client_auth();
    Ok(config)
}

pub(super) fn probe_candidates(
    announcement: &DirectEndpointsAnnouncement,
    stopping: Arc<dyn Fn() -> bool + Send + Sync>,
    external_cancel: Arc<AtomicBool>,
) -> ProbeReport {
    let tls_config = match build_pinned_tls_config(&announcement.spki_sha256) {
        Ok(config) => Arc::new(config),
        Err(error) => {
            return ProbeReport {
                winner: None,
                results: Vec::new(),
                setup_error: Some(error),
            };
        }
    };
    let candidates: Vec<DirectCandidate> = announcement
        .candidates
        .iter()
        .filter(|candidate| {
            candidate.url.starts_with("wss://") && candidate.probe_url.starts_with("https://")
        })
        .take(MAX_PROBE_CANDIDATES)
        .cloned()
        .collect();
    if candidates.is_empty() {
        return ProbeReport {
            winner: None,
            results: Vec::new(),
            setup_error: Some("no valid wss/https direct candidates".to_string()),
        };
    }

    let (tx, rx) = mpsc::channel::<(usize, DirectCandidate, Result<Duration, ProbeFailure>)>();
    let mut tx_opt = Some(tx);
    let mut active = 0usize;
    let mut pending = candidates.into_iter().enumerate();
    let cancel = Arc::new(AtomicBool::new(false));
    let mut best: Option<(DirectCandidate, Duration)> = None;
    let mut first_success_at: Option<Instant> = None;
    let mut results = Vec::new();
    let mut in_flight: HashMap<usize, DirectCandidate> = HashMap::new();

    let spawn_one = |index: usize,
                     candidate: DirectCandidate,
                     tls_config: Arc<ClientConfig>,
                     probe_token: String,
                     stopping: Arc<dyn Fn() -> bool + Send + Sync>,
                     cancel: Arc<AtomicBool>,
                     external_cancel: Arc<AtomicBool>,
                     tx: mpsc::Sender<(usize, DirectCandidate, Result<Duration, ProbeFailure>)>| {
        thread::spawn(move || {
            let combined_stopping: Arc<dyn Fn() -> bool + Send + Sync> =
                Arc::new(move || stopping() || external_cancel.load(Ordering::SeqCst));
            let result =
                probe_single_candidate(&candidate, &tls_config, &probe_token, combined_stopping, cancel);
            let _ = tx.send((index, candidate, result));
        });
    };

    while active < MAX_PROBE_CONCURRENCY {
        let Some((index, candidate)) = pending.next() else {
            break;
        };
        if let Some(sender) = tx_opt.as_ref() {
            in_flight.insert(index, candidate.clone());
            spawn_one(
                index,
                candidate,
                Arc::clone(&tls_config),
                announcement.probe_token.clone(),
                Arc::clone(&stopping),
                Arc::clone(&cancel),
                Arc::clone(&external_cancel),
                sender.clone(),
            );
        }
        active += 1;
    }
    if pending.len() == 0 {
        tx_opt = None;
    }

    while active > 0 {
        if stopping() || external_cancel.load(Ordering::SeqCst) {
            cancel.store(true, Ordering::SeqCst);
            break;
        }
        let wait = if let Some(at) = first_success_at {
            let remaining = HAPPY_EYEBALLS_SETTLE.saturating_sub(at.elapsed());
            if remaining.is_zero() {
                cancel.store(true, Ordering::SeqCst);
                break;
            }
            remaining
        } else {
            PROBE_TIMEOUT + Duration::from_millis(200)
        };

        match rx.recv_timeout(wait) {
            Ok((index, candidate, outcome)) => {
                active -= 1;
                in_flight.remove(&index);
                match outcome {
                    Ok(rtt) => {
                        results.push(DirectProbeCandidateResult {
                            endpoint: sanitize_endpoint(&candidate.url),
                            scope: candidate.scope.clone(),
                            outcome: "ok".to_string(),
                            stage: None,
                            rtt_ms: Some(rtt.as_millis().min(u64::MAX as u128) as u64),
                            error: None,
                        });
                        if first_success_at.is_none() {
                            first_success_at = Some(Instant::now());
                        }
                        let replace = match &best {
                            None => true,
                            Some((current, current_rtt)) => {
                                rtt + Duration::from_millis(2) < *current_rtt
                                    || (rtt.abs_diff(*current_rtt) <= Duration::from_millis(2)
                                        && candidate.priority > current.priority)
                            }
                        };
                        if replace {
                            best = Some((candidate, rtt));
                        }
                    }
                    Err(failure) => {
                        let outcome = if failure.stage == "cancelled" {
                            "cancelled"
                        } else {
                            "failed"
                        };
                        results.push(DirectProbeCandidateResult {
                            endpoint: sanitize_endpoint(&candidate.url),
                            scope: candidate.scope.clone(),
                            outcome: outcome.to_string(),
                            stage: Some(failure.stage.to_string()),
                            rtt_ms: None,
                            error: Some(failure.message),
                        });
                    }
                }
                if first_success_at.is_none()
                    && !stopping()
                    && !external_cancel.load(Ordering::SeqCst)
                    && let Some((next_index, next_candidate)) = pending.next()
                {
                    if let Some(sender) = tx_opt.as_ref() {
                        in_flight.insert(next_index, next_candidate.clone());
                        spawn_one(
                            next_index,
                            next_candidate,
                            Arc::clone(&tls_config),
                            announcement.probe_token.clone(),
                            Arc::clone(&stopping),
                            Arc::clone(&cancel),
                            Arc::clone(&external_cancel),
                            sender.clone(),
                        );
                        active += 1;
                    }
                    if pending.len() == 0 {
                        tx_opt = None;
                    }
                } else if first_success_at.is_some() {
                    tx_opt = None;
                }
            }
            Err(_) => {
                cancel.store(true, Ordering::SeqCst);
                break;
            }
        }
    }

    let cancelled_reason = if external_cancel.load(Ordering::SeqCst) {
        "cancelled by updated candidate announcement"
    } else if best.is_some() {
        "cancelled after faster winner settled"
    } else {
        "probe timed out"
    };
    let mut remaining_in_flight: Vec<(usize, DirectCandidate)> = in_flight.into_iter().collect();
    remaining_in_flight.sort_by_key(|(idx, _)| *idx);
    for (_, candidate) in remaining_in_flight {
        results.push(DirectProbeCandidateResult {
            endpoint: sanitize_endpoint(&candidate.url),
            scope: candidate.scope,
            outcome: "cancelled".to_string(),
            stage: Some("cancelled".to_string()),
            rtt_ms: None,
            error: Some(cancelled_reason.to_string()),
        });
    }
    let skipped_reason = if external_cancel.load(Ordering::SeqCst) {
        "not started because candidates were updated"
    } else if best.is_some() {
        "not started after winner settled"
    } else {
        "not started because probe stopped"
    };
    for (_, candidate) in pending {
        results.push(DirectProbeCandidateResult {
            endpoint: sanitize_endpoint(&candidate.url),
            scope: candidate.scope,
            outcome: "skipped".to_string(),
            stage: Some("policy".to_string()),
            rtt_ms: None,
            error: Some(skipped_reason.to_string()),
        });
    }

    ProbeReport {
        winner: best.map(|(candidate, rtt)| ProbeWinner {
            candidate,
            rtt,
            spki_sha256: announcement.spki_sha256.clone(),
        }),
        results,
        setup_error: None,
    }
}

pub(super) fn probe_single_candidate(
    candidate: &DirectCandidate,
    tls_config: &Arc<ClientConfig>,
    probe_token: &str,
    stopping: Arc<dyn Fn() -> bool + Send + Sync>,
    cancel: Arc<AtomicBool>,
) -> Result<Duration, ProbeFailure> {
    let fail = |stage: &'static str, message: String| ProbeFailure { stage, message };
    let url = Url::parse(&candidate.probe_url)
        .map_err(|error| fail("url", format!("invalid probe URL: {error}")))?;
    if url.scheme() != "https" {
        return Err(fail("url", "direct probe URL must use https".to_string()));
    }
    let host = url
        .host_str()
        .ok_or_else(|| fail("url", "probe URL missing host".to_string()))?;
    let port = url
        .port_or_known_default()
        .ok_or_else(|| fail("url", "probe URL missing port".to_string()))?;
    let addrs = resolve_all_addrs(&url, port).map_err(|message| fail("dns", message))?;
    let deadline = Instant::now() + PROBE_TIMEOUT;

    let mut tcp = None;
    let mut last_error = None;
    for addr in addrs {
        if stopping() || cancel.load(Ordering::SeqCst) {
            return Err(fail("cancelled", "probe cancelled".to_string()));
        }
        let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
            return Err(fail("tcp", "probe TCP connect timed out".to_string()));
        };
        match TcpStream::connect_timeout(&addr, remaining) {
            Ok(stream) => {
                tcp = Some(stream);
                break;
            }
            Err(error) => last_error = Some(error),
        }
    }
    let tcp = tcp.ok_or_else(|| {
        fail(
            "tcp",
            format!(
                "probe TCP connect failed: {}",
                last_error
                    .map(|error| error.to_string())
                    .unwrap_or_else(|| "no reachable address".to_string())
            ),
        )
    })?;
    let _ = tcp.set_nodelay(true);
    let _guard = SocketDeadline::new(&tcp, deadline, move || {
        stopping() || cancel.load(Ordering::SeqCst)
    })
    .map_err(|message| fail("tcp", message))?;

    let server_name_host = host.trim_start_matches('[').trim_end_matches(']');
    let server_name = ServerName::try_from(server_name_host.to_string())
        .or_else(|_| ServerName::try_from("devshell-reverse-direct.local".to_string()))
        .map_err(|error| fail("tls", format!("invalid TLS server name: {error}")))?;
    let conn = ClientConnection::new(Arc::clone(tls_config), server_name)
        .map_err(|error| fail("tls", format!("failed to init TLS client: {error}")))?;
    let mut tls = StreamOwned::new(conn, tcp);

    // Measure RTT around the authenticated HTTP probe after TLS handshake + SPKI pin succeeds.
    tls.conn
        .complete_io(&mut tls.sock)
        .map_err(|error| fail("tls", format!("pinned TLS handshake failed: {error}")))?;

    let path = url.path();
    let request = format!(
        "GET {path} HTTP/1.1\r\nHost: {host}:{port}\r\nX-Devshell-Probe-Token: {probe_token}\r\nConnection: close\r\n\r\n"
    );
    let started = Instant::now();
    tls.write_all(request.as_bytes())
        .map_err(|error| fail("probe", format!("probe write failed: {error}")))?;
    tls.flush()
        .map_err(|error| fail("probe", format!("probe flush failed: {error}")))?;

    let head = read_http_status_line(&mut tls).map_err(|message| fail("probe", message))?;
    let rtt = started.elapsed();
    if head.starts_with("HTTP/1.1 204") || head.starts_with("HTTP/1.0 204") {
        Ok(rtt)
    } else {
        Err(fail(
            "probe",
            format!(
                "probe rejected: {}",
                head.lines().next().unwrap_or("")
            ),
        ))
    }
}

fn read_http_status_line(reader: &mut impl Read) -> Result<String, String> {
    let mut buf = [0_u8; 256];
    let mut filled = 0_usize;
    while filled < buf.len() {
        match reader.read(&mut buf[filled..]) {
            Ok(0) => break,
            Ok(n) => {
                filled += n;
                if buf[..filled].windows(2).any(|w| w == b"\r\n") {
                    break;
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(error) => return Err(format!("probe read failed: {error}")),
        }
    }
    Ok(std::str::from_utf8(&buf[..filled])
        .unwrap_or("")
        .to_string())
}

fn resolve_all_addrs(url: &Url, port: u16) -> Result<Vec<SocketAddr>, String> {
    let addrs: Vec<SocketAddr> = url
        .socket_addrs(|| Some(port))
        .map_err(|error| format!("failed to resolve {url}: {error}"))?;
    if addrs.is_empty() {
        return Err(format!("no address resolved for {url}"));
    }
    Ok(addrs)
}

fn constant_time_eq(left: &[u8], right: &[u8]) -> bool {
    if left.len() != right.len() {
        return false;
    }
    let mut diff = 0_u8;
    for (a, b) in left.iter().zip(right.iter()) {
        diff |= a ^ b;
    }
    diff == 0
}

/// Extracts the exact DER-encoded SubjectPublicKeyInfo TLV slice from an X.509 certificate.
pub(super) fn extract_spki_der(cert_der: &[u8]) -> Result<&[u8], String> {
    let (cert_body, _) = read_tlv(cert_der, 0x30)?;
    let (tbs_body, _) = read_tlv(cert_body, 0x30)?;

    let mut rest = tbs_body;
    // Optional [0] EXPLICIT version
    if rest.first() == Some(&0xa0) {
        let (_, next) = read_tlv(rest, 0xa0)?;
        rest = next;
    }
    // serialNumber (INTEGER)
    let (_, next) = read_tlv(rest, 0x02)?;
    rest = next;
    // signature (AlgorithmIdentifier SEQUENCE)
    let (_, next) = read_tlv(rest, 0x30)?;
    rest = next;
    // issuer (Name SEQUENCE)
    let (_, next) = read_tlv(rest, 0x30)?;
    rest = next;
    // validity (Validity SEQUENCE)
    let (_, next) = read_tlv(rest, 0x30)?;
    rest = next;
    // subject (Name SEQUENCE)
    let (_, next) = read_tlv(rest, 0x30)?;
    rest = next;
    // subjectPublicKeyInfo (SEQUENCE) — return full TLV bytes (tag + len + content)
    let (spki_tlv, _) = read_tlv_full(rest, 0x30)?;
    Ok(spki_tlv)
}

fn read_tlv(input: &[u8], expected_tag: u8) -> Result<(&[u8], &[u8]), String> {
    let (full, rest) = read_tlv_full(input, expected_tag)?;
    let header_len = tlv_header_len(full)?;
    Ok((&full[header_len..], rest))
}

fn read_tlv_full(input: &[u8], expected_tag: u8) -> Result<(&[u8], &[u8]), String> {
    let first = *input.first().ok_or("unexpected EOF in DER")?;
    if first != expected_tag {
        return Err(format!(
            "unexpected DER tag 0x{first:02x}, expected 0x{expected_tag:02x}"
        ));
    }
    let header_len = tlv_header_len(input)?;
    let content_len = tlv_content_len(input)?;
    let total = header_len
        .checked_add(content_len)
        .ok_or("DER length overflow")?;
    if total > input.len() {
        return Err("truncated DER element".to_string());
    }
    Ok((&input[..total], &input[total..]))
}

fn tlv_header_len(input: &[u8]) -> Result<usize, String> {
    let len_byte = *input.get(1).ok_or("missing DER length byte")?;
    if len_byte & 0x80 == 0 {
        Ok(2)
    } else {
        let count = (len_byte & 0x7f) as usize;
        if count == 0 || count > 4 {
            return Err("unsupported DER length encoding".to_string());
        }
        Ok(2 + count)
    }
}

fn tlv_content_len(input: &[u8]) -> Result<usize, String> {
    let len_byte = *input.get(1).ok_or("missing DER length byte")?;
    if len_byte & 0x80 == 0 {
        Ok(len_byte as usize)
    } else {
        let count = (len_byte & 0x7f) as usize;
        if count == 0 || count > 4 || input.len() < 2 + count {
            return Err("invalid DER long-form length".to_string());
        }
        let mut len = 0usize;
        for byte in &input[2..2 + count] {
            len = (len << 8) | (*byte as usize);
        }
        Ok(len)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn upgrade_policy_enforces_hysteresis_cooldown_and_blacklist() {
        assert!(DirectUpgradePolicy::should_upgrade(
            Some(Duration::from_millis(74)),
            Duration::from_millis(3),
            false,
        ));
        assert!(!DirectUpgradePolicy::should_upgrade(
            Some(Duration::from_millis(20)),
            Duration::from_millis(12),
            false,
        ));
        assert!(DirectUpgradePolicy::should_upgrade(
            None,
            Duration::from_millis(5),
            false,
        ));
        assert!(DirectUpgradePolicy::should_upgrade(
            None,
            Duration::from_millis(40),
            true,
        ));

        let mut policy = DirectUpgradePolicy::default();
        let now = Instant::now();
        assert!(!policy.in_cooldown(now));
        policy.mark_attempt(now);
        assert!(policy.in_cooldown(now + Duration::from_secs(10)));
        assert!(!policy.in_cooldown(now + Duration::from_secs(61)));

        policy.record_direct_disconnect(
            "wss://10.10.20.100:18443/reverse/v1/connect",
            Duration::from_secs(5),
            now,
        );
        assert!(policy.is_blacklisted(
            "wss://10.10.20.100:18443/reverse/v1/connect",
            now + Duration::from_secs(30)
        ));
        assert!(!policy.is_blacklisted(
            "wss://10.10.20.100:18443/reverse/v1/connect",
            now + Duration::from_secs(121)
        ));
    }

    #[test]
    fn extract_spki_der_parses_minimal_x509_tbs() {
        // Minimal synthetic Certificate { tbsCertificate { [0] v3, serial, sig, issuer, validity, subject, spki } }
        let spki = [0x30, 0x03, 0x05, 0x01, 0x00];
        let mut tbs_body = Vec::new();
        tbs_body.extend_from_slice(&[0xa0, 0x03, 0x02, 0x01, 0x02]); // [0] v3
        tbs_body.extend_from_slice(&[0x02, 0x01, 0x01]); // serial
        tbs_body.extend_from_slice(&[0x30, 0x00]); // sig alg
        tbs_body.extend_from_slice(&[0x30, 0x00]); // issuer
        tbs_body.extend_from_slice(&[0x30, 0x00]); // validity
        tbs_body.extend_from_slice(&[0x30, 0x00]); // subject
        tbs_body.extend_from_slice(&spki); // spki

        let mut cert_body = Vec::new();
        cert_body.push(0x30);
        cert_body.push(tbs_body.len() as u8);
        cert_body.extend_from_slice(&tbs_body);

        let mut cert = Vec::new();
        cert.push(0x30);
        cert.push(cert_body.len() as u8);
        cert.extend_from_slice(&cert_body);

        assert_eq!(extract_spki_der(&cert).unwrap(), &spki);
    }

    #[test]
    fn pinned_tls_rejects_mismatched_spki_before_sending_http_bytes() {
        // Verify that invalid SPKI length is rejected upfront and mismatch fails in verifier.
        assert!(PinnedSpkiVerifier::new("not-32-bytes").is_err());
        let expected = URL_SAFE_NO_PAD.encode([0x42_u8; 32]);
        let verifier = PinnedSpkiVerifier::new(&expected).unwrap();

        let spki = [0x30, 0x03, 0x05, 0x01, 0x00];
        let mut tbs_body = Vec::new();
        tbs_body.extend_from_slice(&[0xa0, 0x03, 0x02, 0x01, 0x02]);
        tbs_body.extend_from_slice(&[0x02, 0x01, 0x01]);
        tbs_body.extend_from_slice(&[0x30, 0x00]);
        tbs_body.extend_from_slice(&[0x30, 0x00]);
        tbs_body.extend_from_slice(&[0x30, 0x00]);
        tbs_body.extend_from_slice(&[0x30, 0x00]);
        tbs_body.extend_from_slice(&spki);
        let mut cert_body = vec![0x30, tbs_body.len() as u8];
        cert_body.extend_from_slice(&tbs_body);
        let mut cert = vec![0x30, cert_body.len() as u8];
        cert.extend_from_slice(&cert_body);

        let cert_der = CertificateDer::from(cert);
        let name = ServerName::try_from("127.0.0.1".to_string()).unwrap();
        let err = verifier.verify_server_cert(&cert_der, &[], &name, &[], UnixTime::now());
        assert!(err.is_err());

        // Matching SPKI passes verification.
        let matching = URL_SAFE_NO_PAD.encode(digest::digest(&digest::SHA256, &spki).as_ref());
        let ok_verifier = PinnedSpkiVerifier::new(&matching).unwrap();
        assert!(
            ok_verifier
                .verify_server_cert(&cert_der, &[], &name, &[], UnixTime::now())
                .is_ok()
        );
    }

    #[test]
    fn read_http_status_line_handles_fragmented_reads() {
        struct ChunkedReader<'a>(&'a [&'a [u8]]);
        impl Read for ChunkedReader<'_> {
            fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
                let Some((first, rest)) = self.0.split_first() else {
                    return Ok(0);
                };
                self.0 = rest;
                let n = first.len().min(buf.len());
                buf[..n].copy_from_slice(&first[..n]);
                Ok(n)
            }
        }
        let mut reader = ChunkedReader(&[b"HT", b"TP/1.1 ", b"204 No Content\r\n", b"\r\n"]);
        let head = read_http_status_line(&mut reader).unwrap();
        assert!(
            head.starts_with("HTTP/1.1 204"),
            "unexpected head: {head:?}"
        );
    }

    #[test]
    fn probe_candidates_records_failure_stage_without_leaking_probe_token() {
        // Bind and immediately drop a loopback TCP listener to get an unused port.
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        drop(listener);

        let secret_token = "super-secret-probe-token-999";
        let announcement = DirectEndpointsAnnouncement {
            accepts_diag: false,
            candidates: vec![DirectCandidate {
                url: format!("wss://127.0.0.1:{port}/reverse/v1/connect?token={secret_token}"),
                probe_url: format!("https://127.0.0.1:{port}/reverse/v1/probe"),
                scope: "lan".to_string(),
                priority: 100,
            }],
            spki_sha256: URL_SAFE_NO_PAD.encode([0x11_u8; 32]),
            probe_token: secret_token.to_string(),
            ttl_sec: 60,
            version: 1,
        };

        let report = probe_candidates(
            &announcement,
            Arc::new(|| false),
            Arc::new(AtomicBool::new(false)),
        );
        assert!(report.winner.is_none());
        assert!(report.setup_error.is_none());
        assert_eq!(report.results.len(), 1);
        let entry = &report.results[0];
        assert_eq!(entry.endpoint, format!("127.0.0.1:{port}"));
        assert_eq!(entry.scope, "lan");
        assert_eq!(entry.outcome, "failed");
        assert_eq!(entry.stage.as_deref(), Some("tcp"));
        let err = entry.error.as_deref().unwrap_or("");
        assert!(!err.is_empty());
        assert!(!err.contains(secret_token));
        assert!(!entry.endpoint.contains(secret_token));
    }
}

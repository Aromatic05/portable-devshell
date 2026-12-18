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

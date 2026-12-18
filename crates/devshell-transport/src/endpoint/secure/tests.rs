use super::*;
use ring::signature::{ECDSA_P256_SHA256_FIXED_SIGNING, EcdsaKeyPair, KeyPair};
use serde_json::json;

impl SecurePeer {
    fn set_max_session_packets_for_test(&mut self, limit: u64) {
        assert!((1..=MAX_SESSION_PACKETS).contains(&limit));
        self.max_session_packets = limit;
    }

    fn set_init_limits_for_test(&mut self, max_seen: usize, max_per_grant: usize) {
        self.max_seen_sessions = max_seen;
        self.max_inits_per_grant = max_per_grant;
    }

    fn set_renewal_retry_ms_for_test(&mut self, retry_ms: u64) {
        self.renewal_retry_ms = retry_ms;
    }
}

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

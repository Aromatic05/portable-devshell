//! Explicit local microbenchmark. Run with cargo test --release ... --ignored --nocapture.
use super::*;
use ring::{
    rand::SystemRandom,
    signature::{ECDSA_P256_SHA256_FIXED_SIGNING, EcdsaKeyPair, KeyPair},
};
use serde_json::json;
use std::time::Instant;

#[test]
#[ignore = "explicit local performance benchmark"]
fn secure_envelope_benchmark() {
    let rng = SystemRandom::new();
    let doc = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &rng).unwrap();
    let signer =
        EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, doc.as_ref(), &rng).unwrap();
    let authority = URL_SAFE_NO_PAD.encode(signer.public_key().as_ref());
    let mut a = SecurePeer::new("bench-a".into());
    let mut b = SecurePeer::new("bench-b".into());
    a.set_authority(&authority).unwrap();
    b.set_authority(&authority).unwrap();
    let claims = json!({
        "grantId":"benchmark", "initiatorHost":"bench-a", "targetHost":"bench-b",
        "initiatorKey":a.public_key(), "targetKey":b.public_key(),
        "allowedPorts":["artifact"], "expiresAt":now_epoch_ms()+600_000
    });
    let signed = format!(
        "{}.{}",
        URL_SAFE_NO_PAD.encode(HEADER),
        URL_SAFE_NO_PAD.encode(serde_json::to_vec(&claims).unwrap())
    );
    let signature = signer.sign(&rng, signed.as_bytes()).unwrap();
    let token = format!("{}.{}", signed, URL_SAFE_NO_PAD.encode(signature.as_ref()));
    a.install(&token).unwrap();
    b.install(&token).unwrap();
    let source = Address {
        host: "bench-a".into(),
        port: "artifact".into(),
    };
    let dest = Address {
        host: "bench-b".into(),
        port: "artifact".into(),
    };
    let open = Envelope {
        source: source.clone(),
        dest: dest.clone(),
        packet: Packet::Stream(StreamPacket::Open {
            id: "bench".into(),
            name: "pull".into(),
            message: None,
        }),
    };
    let init = a.seal(open).unwrap();
    let sid = match &init.packet {
        Packet::Secure(SecurePacket {
            body: SecureBody::Init { session_id, .. },
            ..
        }) => session_id.clone(),
        _ => panic!("expected init"),
    };
    b.open(init).unwrap();
    if let Some(ack) = b.seal_ack(&sid).unwrap() {
        a.open(ack).unwrap();
    }
    let mut seq = 0;
    for size in [64usize, 4096, 65536] {
        for secure in [false, true] {
            let count = if size == 65536 { 300 } else { 1000 };
            let mut run = |n: usize| {
                let start = Instant::now();
                let mut wire_bytes = 0;
                for _ in 0..n {
                    seq += 1;
                    let e = Envelope {
                        source: source.clone(),
                        dest: dest.clone(),
                        packet: Packet::Stream(StreamPacket::Data {
                            id: "bench".into(),
                            seq,
                            message: None,
                            bytes: Some(vec![42; size]),
                        }),
                    };
                    let wire = encode(&if secure { a.seal(e).unwrap() } else { e }).unwrap();
                    wire_bytes += wire.len();
                    let decoded = EnvelopeDecoder::default()
                        .push(&wire)
                        .unwrap()
                        .pop()
                        .unwrap();
                    let received = if secure {
                        b.open(decoded).unwrap().0.unwrap()
                    } else {
                        decoded
                    };
                    assert!(
                        matches!(received.packet, Packet::Stream(StreamPacket::Data { bytes:Some(bytes), .. }) if bytes.len()==size)
                    );
                }
                (start.elapsed().as_secs_f64(), wire_bytes as f64 / n as f64)
            };
            run(50);
            let mut samples = [run(count), run(count), run(count)];
            samples.sort_by(|a, b| a.0.total_cmp(&b.0));
            let (seconds, wire_bytes) = samples[1];
            println!(
                "{}",
                json!({"runtime":"Rust","mode":if secure {"session"} else {"plain"},"size":size,"count":count,
                "usPerEnvelope":seconds*1e6/count as f64,"mibPerSec":size as f64*count as f64/seconds/1048576.0,"wireBytes":wire_bytes})
            );
        }
    }
}

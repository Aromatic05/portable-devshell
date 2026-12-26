use std::sync::atomic::Ordering;
use std::sync::{Arc, mpsc};
use std::thread;
use std::time::Duration;

use serde_json::{Value, json};
use tempfile::tempdir;

use crate::capability::artifact::payload::ArtifactPayloadStore;
use crate::capability::artifact::receive::ArtifactReceiveStore;
use crate::capability::artifact::store::ArtifactStore;
use crate::capability::rpc::router::RpcRouter;
use crate::instance::runtime::{PlatformInfo, WorkerRuntimeContext};
use crate::instance::sandbox::SecurityMode;
use crate::instance::storage::ExtensionResourceStore;
use crate::instance::{InstanceName, build_config};
use crate::tool::ToolRegistry;
use crate::transport::envelope::{Address, Envelope};
use crate::transport::frame::FrameRole;
use crate::transport::packet::{Packet, RpcPacket};
use crate::transport::webrtc_bridge;

use crate::transport::endpoint::EndpointContext;
use crate::transport::endpoint::peer::{
    PEER_AUTH_PORT, PEER_PING_METHOD, PeerGrant, PeerScope, generate_peer_nonce, now_epoch_ms,
};
use crate::transport::endpoint::router::{EndpointRouter, RouteTarget, serve_direct_peer_channel};
use crate::transport::endpoint::rpc::dispatch_rpc;

fn test_context(instance: &str) -> (tempfile::TempDir, EndpointContext) {
    let dir = tempdir().expect("tempdir");
    let parsed = InstanceName::parse(instance).unwrap();
    let artifacts = ArtifactStore::new(dir.path().join("artifacts")).unwrap();
    let payloads = ArtifactPayloadStore::new(dir.path().join("payloads"), artifacts).unwrap();
    let receives = ArtifactReceiveStore::new(dir.path().join("receives")).unwrap();
    let runtime = WorkerRuntimeContext {
        instance: parsed.clone(),
        platform: PlatformInfo {
            os: std::env::consts::OS,
            arch: std::env::consts::ARCH,
        },
        security_mode: SecurityMode::Disabled,
        worker_sha256: None,
    };
    let rpc_router = Arc::new(RpcRouter::new(
        build_config(&parsed).unwrap(),
        runtime,
        Arc::new(ToolRegistry::new()),
        payloads,
        receives,
        Arc::new(ExtensionResourceStore::new(dir.path().join("ext"))),
    ));
    (
        dir,
        EndpointContext::new(
            instance,
            rpc_router as Arc<dyn devshell_worker_core::rpc::RpcDispatcher>,
        ),
    )
}

// Public synthetic test identities, issued through the same management API
// used by Control. Never disable endpoint authentication in a test.
fn authorize(a: &EndpointRouter, b: &EndpointRouter, ports: &[&str]) -> String {
    use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
    use ring::{
        rand::SystemRandom,
        signature::{ECDSA_P256_SHA256_FIXED_SIGNING, EcdsaKeyPair, KeyPair},
    };
    let rng = SystemRandom::new();
    let doc = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &rng).unwrap();
    let signer =
        EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, doc.as_ref(), &rng).unwrap();
    let authority = URL_SAFE_NO_PAD.encode(signer.public_key().as_ref());
    let claims = json!({
        "grantId": uuid::Uuid::new_v4().to_string(),
        "initiatorHost": a.local_host(), "targetHost": b.local_host(),
        "initiatorKey": a.configure_trust(&authority).unwrap(),
        "targetKey": b.configure_trust(&authority).unwrap(),
        "allowedPorts": ports, "expiresAt": now_epoch_ms() + 60_000,
    });
    let header = URL_SAFE_NO_PAD.encode(br#"{"alg":"ES256","typ":"devshell-peer-v1"}"#);
    let signed = format!(
        "{header}.{}",
        URL_SAFE_NO_PAD.encode(serde_json::to_vec(&claims).unwrap())
    );
    let signature = signer.sign(&rng, signed.as_bytes()).unwrap();
    a.install_credential(&format!(
        "{signed}.{}",
        URL_SAFE_NO_PAD.encode(signature.as_ref())
    ))
    .unwrap();
    claims["grantId"].as_str().unwrap().to_string()
}

#[test]
fn route_outbound_prefers_peer_over_gateway_and_falls_back_on_revoke() {
    let router = EndpointRouter::new("alpha-worker");
    let remote = EndpointRouter::new("beta-worker");
    authorize(&router, &remote, &["artifact"]);
    let (gw_tx, gw_rx) = mpsc::channel();
    let (peer_tx, peer_rx) = mpsc::channel();

    router.set_gateway(gw_tx, Arc::new(|| {}));

    let env = Envelope {
        source: Address {
            host: "alpha-worker".to_string(),
            port: "artifact".to_string(),
        },
        dest: Address {
            host: "beta-worker".to_string(),
            port: "artifact".to_string(),
        },
        packet: Packet::Rpc(RpcPacket::Request {
            id: "req-1".to_string(),
            method: "artifact.list".to_string(),
            message: Some(json!({})),
        }),
    };

    let env = router.protect(env).unwrap();
    assert_eq!(
        router.route_outbound(env.clone()).unwrap(),
        RouteTarget::Gateway
    );
    assert!(gw_rx.try_recv().is_ok());

    let closed = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let closed_flag = Arc::clone(&closed);
    router
        .register_peer(
            PeerScope {
                grant_id: "g-1".to_string(),
                peer_host: "beta-worker".to_string(),

                expires_at: now_epoch_ms() + 60_000,
            },
            peer_tx,
            Arc::new(move || closed_flag.store(true, Ordering::SeqCst)),
        )
        .unwrap();
    assert_eq!(
        router.route_outbound(env.clone()).unwrap(),
        RouteTarget::Peer {
            grant_id: "g-1".to_string()
        }
    );
    assert!(peer_rx.try_recv().is_ok());

    assert!(router.revoke_by_grant_id("g-1"));
    assert!(closed.load(Ordering::SeqCst));
    assert!(!router.has_peer("beta-worker"));
    assert_eq!(router.route_outbound(env).unwrap(), RouteTarget::Gateway);
    assert!(gw_rx.try_recv().is_ok());
}

#[test]
fn foreign_business_packets_never_downgrade_to_plaintext() {
    let router = EndpointRouter::new("alpha-worker");
    let (tx, rx) = mpsc::channel();
    router.set_gateway(tx, Arc::new(|| {}));
    assert!(
        router
            .call_rpc(
                "beta-worker",
                "artifact",
                "artifact.list",
                None,
                Duration::from_millis(10)
            )
            .is_err()
    );
    assert!(rx.try_recv().is_err());
}

#[test]
fn revoked_credential_cancels_pending_stream_without_closing_gateway() {
    let (_dir, ctx) = test_context("alpha-box");
    let remote = EndpointRouter::new("beta-worker");
    let id = authorize(&ctx.peer_router, &remote, &["artifact"]);
    let (tx, rx) = mpsc::channel();
    ctx.peer_router.set_gateway(tx, Arc::new(|| {}));
    let (_, stream) = ctx
        .peer_router
        .open_stream("beta-worker", "artifact", "pull", None)
        .unwrap();
    remote
        .open_secure(rx.recv_timeout(Duration::from_secs(1)).unwrap())
        .unwrap();
    ctx.peer_router.revoke_credential(&id, None).unwrap();
    ctx.peer_router.reap_secure(ctx.router.as_ref());
    assert!(matches!(stream.recv(Duration::from_secs(1)).unwrap(),
        crate::transport::packet::StreamPacket::Cancel { error: Some(error), .. }
        if error.code.as_deref() == Some("transport.credentialInvalidated")));
    assert!(ctx.peer_router.has_gateway());
}

#[test]
fn gateway_rpc_reply_resolves_endpoint_router_pending_call() {
    let (_dir, ctx) = test_context("alpha-box");
    let remote = EndpointRouter::new("beta-box-worker");
    authorize(&ctx.peer_router, &remote, &["artifact"]);
    let (gw_tx, gw_rx) = mpsc::channel::<Envelope>();
    let gateway_link_id = ctx.peer_router.set_gateway(gw_tx, Arc::new(|| {}));

    let ctx_for_reply = ctx.clone();
    let responder = thread::spawn(move || {
        let req = gw_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("gateway req");
        let (req, _, _) = remote.open_secure(req).unwrap();
        let req = req.expect("inner rpc request");
        let req_id = match req.packet {
            Packet::Rpc(RpcPacket::Request { id, .. }) => id,
            other => panic!("expected RPC request, got {other:?}"),
        };
        let (events_tx, _events_rx) = mpsc::channel();
        let reply = remote
            .protect(Envelope {
                source: req.dest,
                dest: req.source,
                packet: Packet::Rpc(RpcPacket::Reply {
                    id: req_id,
                    message: Some(json!({ "via": "gateway-ok" })),
                }),
            })
            .unwrap();
        let (reply, _, _) = ctx_for_reply.peer_router.open_secure(reply).unwrap();
        let reply = reply.expect("inner rpc reply");
        let Packet::Rpc(packet) = reply.packet else {
            panic!("expected RPC reply");
        };
        dispatch_rpc(
            reply.source,
            reply.dest,
            packet,
            &events_tx,
            &ctx_for_reply,
            gateway_link_id,
            None,
        )
        .expect("dispatch gateway reply");
    });

    let (target, val) = ctx
        .peer_router
        .call_rpc(
            "beta-box-worker",
            "artifact",
            "artifact.list",
            Some(json!({})),
            Duration::from_secs(5),
        )
        .expect("gateway fallback call_rpc must complete");
    assert_eq!(target, RouteTarget::Gateway);
    assert_eq!(val, json!({ "via": "gateway-ok" }));
    responder.join().unwrap();
}

#[test]
fn worker_to_worker_real_udp_dtls_peer_route_auth_scope_management_isolation_and_revoke() {
    let (_dir_a, ctx_a) = test_context("alpha-box");
    let (_dir_b, ctx_b) = test_context("beta-box");

    let router_a = Arc::clone(&ctx_a.peer_router);
    let router_b = Arc::clone(&ctx_b.peer_router);
    authorize(&router_a, &router_b, &["artifact"]);

    let (gw_tx, gw_rx) = mpsc::channel();
    router_a.set_gateway(gw_tx, Arc::new(|| {}));

    let (offer_sdp, dial_handle) =
        webrtc_bridge::dial_in_process(&[], &[], &[]).expect("dial_in_process");
    let (answer_sdp, accept_handle) =
        webrtc_bridge::accept_offer_in_process(&offer_sdp, &[], &[], &[])
            .expect("accept_offer_in_process");
    dial_handle
        .sender()
        .accept_answer(answer_sdp)
        .expect("accept_answer");

    let secret = format!(
        "{}{}",
        generate_peer_nonce().unwrap(),
        generate_peer_nonce().unwrap()
    );
    let grant = PeerGrant {
        grant_id: "grant-w2w-1".to_string(),
        initiator_host: "alpha-box-worker".to_string(),
        target_host: "beta-box-worker".to_string(),

        expires_at: now_epoch_ms() + 60_000,
        session_secret: secret,
    };

    let (ready_a_tx, ready_a_rx) = mpsc::channel();
    let (ready_b_tx, ready_b_rx) = mpsc::channel();

    let ra = Arc::clone(&router_a);
    let ga = grant.clone();
    let th_a = thread::spawn(move || {
        let _ = serve_direct_peer_channel(
            ra,
            ctx_a,
            ga,
            FrameRole::Opener,
            dial_handle,
            Some(ready_a_tx),
        );
    });

    let rb = Arc::clone(&router_b);
    let gb = grant.clone();
    let th_b = thread::spawn(move || {
        let _ = serve_direct_peer_channel(
            rb,
            ctx_b,
            gb,
            FrameRole::Acceptor,
            accept_handle,
            Some(ready_b_tx),
        );
    });

    ready_a_rx
        .recv_timeout(Duration::from_secs(10))
        .expect("alpha ready recv")
        .expect("alpha peer auth ok");
    ready_b_rx
        .recv_timeout(Duration::from_secs(10))
        .expect("beta ready recv")
        .expect("beta peer auth ok");

    // 1. Liveness ping over direct Peer Route succeeds.
    let (target, pong) = router_a
        .call_rpc(
            "beta-box-worker",
            PEER_AUTH_PORT,
            PEER_PING_METHOD,
            Some(json!({})),
            Duration::from_secs(5),
        )
        .expect("direct ping");
    assert_eq!(
        target,
        RouteTarget::Peer {
            grant_id: "grant-w2w-1".to_string()
        }
    );
    assert_eq!(pong.get("pong").and_then(Value::as_bool), Some(true));

    // 2. Unauthorized data port (`core`) is strictly denied by the end-to-end credential.
    let denied_core = router_a
        .call_rpc(
            "beta-box-worker",
            "core",
            "worker.ping",
            Some(json!({})),
            Duration::from_secs(5),
        )
        .expect_err("unauthorized core port must fail");
    assert!(
        denied_core.contains("credential"),
        "unexpected error: {denied_core}"
    );

    // 3. Management port (`peer`) is hard-isolated and strictly denied over direct peer link!
    let denied_peer = router_a
        .call_rpc(
            "beta-box-worker",
            "peer",
            "peer.status",
            Some(json!({})),
            Duration::from_secs(5),
        )
        .expect_err("management port peer must be blocked over direct peer channel");
    assert!(
        denied_peer.contains("credential"),
        "unexpected error: {denied_peer}"
    );

    // 4. Revoke tears down direct peer and falls back to gateway.
    assert!(router_a.revoke_by_grant_id("grant-w2w-1"));
    assert!(!router_a.has_peer("beta-box-worker"));

    let fallback_target = router_a
        .route_outbound(Envelope {
            source: Address {
                host: "alpha-box-worker".to_string(),
                port: "artifact".to_string(),
            },
            dest: Address {
                host: "beta-box-worker".to_string(),
                port: "artifact".to_string(),
            },
            packet: Packet::Rpc(RpcPacket::Request {
                id: "after-revoke".to_string(),
                method: "artifact.list".to_string(),
                message: Some(json!({})),
            }),
        })
        .expect("gateway fallback");
    assert_eq!(fallback_target, RouteTarget::Gateway);
    assert!(gw_rx.try_recv().is_ok());

    let _ = router_b.revoke_by_grant_id("grant-w2w-1");
    let _ = th_a.join();
    let _ = th_b.join();
}

#[test]
fn revoke_during_handshake_prevents_zombie_peer_registration() {
    let router = EndpointRouter::new("beta-box-worker");
    let closed = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let closed_flag = Arc::clone(&closed);

    router
        .begin_pending_grant(
            "grant-toctou-rust",
            Arc::new(move || closed_flag.store(true, Ordering::SeqCst)),
        )
        .expect("begin_pending_grant");

    assert!(router.revoke_by_grant_id("grant-toctou-rust"));
    assert!(closed.load(Ordering::SeqCst));

    let (tx, _rx) = mpsc::channel();
    let err = router
        .register_peer(
            PeerScope {
                grant_id: "grant-toctou-rust".to_string(),
                peer_host: "alpha-box-worker".to_string(),

                expires_at: now_epoch_ms() + 60_000,
            },
            tx,
            Arc::new(|| {}),
        )
        .expect_err("revoked grant must never register");
    assert!(err.contains("revoked"));
    assert!(!router.has_peer("alpha-box-worker"));
}

struct EchoMessageFactory;

struct EchoMessageSession {
    sender: crate::transport::endpoint::MessageStreamSender,
}

impl crate::transport::endpoint::MessageStreamSession for EchoMessageSession {
    fn on_message(&mut self, message: serde_json::Value) {
        let _ = self.sender.send_message(json!({ "echo": message }));
    }
}

impl crate::transport::endpoint::MessageStreamServiceFactory for EchoMessageFactory {
    fn handles(&self, port: &str, name: &str) -> bool {
        port == "terminal" && name == "attach"
    }

    fn open(
        &self,
        port: &str,
        name: &str,
        message: serde_json::Value,
        sender: crate::transport::endpoint::MessageStreamSender,
        _credential_metadata: Option<&Value>,
        _owner: Option<devshell_worker_core::rpc::request::RpcOwner>,
    ) -> Option<
        Result<
            Box<dyn crate::transport::endpoint::MessageStreamSession>,
            crate::transport::endpoint::EndpointError,
        >,
    > {
        if !self.handles(port, name) {
            return None;
        }
        let _ = sender.send_message(json!({ "seed": message }));
        Some(Ok(Box::new(EchoMessageSession { sender })))
    }
}

#[test]
fn worker_to_worker_open_stream_over_direct_peer_and_gateway_fallback() {
    let (_dir_a, ctx_a) = test_context("alpha-box");
    let (_dir_b, ctx_b) = test_context("beta-box");
    let ctx_b = ctx_b.with_message_stream_factory(Arc::new(EchoMessageFactory));
    let router_a = Arc::clone(&ctx_a.peer_router);
    let router_b = Arc::clone(&ctx_b.peer_router);
    authorize(&router_a, &router_b, &["terminal"]);

    let (gw_tx, gw_rx) = mpsc::channel();
    router_a.set_gateway(gw_tx, Arc::new(|| {}));

    let (offer_sdp, handle_a) =
        webrtc_bridge::dial_in_process(&[], &[], &[]).expect("dial_in_process");
    let (answer_sdp, handle_b) = webrtc_bridge::accept_offer_in_process(&offer_sdp, &[], &[], &[])
        .expect("accept_offer_in_process");
    handle_a
        .sender()
        .accept_answer(answer_sdp)
        .expect("accept_answer on initiator");

    let secret = format!(
        "{}{}",
        generate_peer_nonce().unwrap(),
        generate_peer_nonce().unwrap()
    );
    let grant = PeerGrant {
        grant_id: "grant-stream-w2w".to_string(),
        initiator_host: "alpha-box-worker".to_string(),
        target_host: "beta-box-worker".to_string(),

        expires_at: now_epoch_ms() + 60_000,
        session_secret: secret,
    };

    let (ready_a_tx, ready_a_rx) = mpsc::channel();
    let (ready_b_tx, ready_b_rx) = mpsc::channel();

    let ra = Arc::clone(&router_a);
    let ca = ctx_a.clone();
    let ga = grant.clone();
    let th_a = std::thread::spawn(move || {
        let _ =
            serve_direct_peer_channel(ra, ca, ga, FrameRole::Opener, handle_a, Some(ready_a_tx));
    });

    let rb = Arc::clone(&router_b);
    let cb = ctx_b.clone();
    let gb = grant.clone();
    let th_b = std::thread::spawn(move || {
        let _ =
            serve_direct_peer_channel(rb, cb, gb, FrameRole::Acceptor, handle_b, Some(ready_b_tx));
    });

    ready_a_rx
        .recv_timeout(Duration::from_secs(10))
        .expect("alpha ready recv")
        .expect("alpha peer auth ok");
    ready_b_rx
        .recv_timeout(Duration::from_secs(10))
        .expect("beta ready recv")
        .expect("beta peer auth ok");
    assert!(router_a.has_peer("beta-box-worker"));

    let (target, mut stream) = router_a
        .open_stream(
            "beta-box-worker",
            "terminal",
            "attach",
            Some(json!({ "terminalId": "term-1", "generation": 1 })),
        )
        .expect("open_stream over direct peer");
    assert_eq!(
        target,
        RouteTarget::Peer {
            grant_id: "grant-stream-w2w".to_string()
        }
    );

    let seed = stream
        .recv(Duration::from_secs(5))
        .expect("receive seed message");
    match seed {
        crate::transport::packet::StreamPacket::Data {
            message: Some(val), ..
        } => {
            assert_eq!(val["seed"]["terminalId"], json!("term-1"));
        }
        other => panic!("expected seed StreamPacket::Data, got {other:?}"),
    }

    stream
        .send_message(json!({ "name": "input", "data": "ls\n" }))
        .expect("send_message");
    let echoed = stream
        .recv(Duration::from_secs(5))
        .expect("receive echoed message");
    match echoed {
        crate::transport::packet::StreamPacket::Data {
            message: Some(val), ..
        } => {
            assert_eq!(val["echo"]["name"], json!("input"));
            assert_eq!(val["echo"]["data"], json!("ls\n"));
        }
        other => panic!("expected echo StreamPacket::Data, got {other:?}"),
    }
    stream.close();

    // After revoking direct peer, open_stream transparently falls back to Control Gateway.
    assert!(router_a.revoke_by_grant_id("grant-stream-w2w"));
    let (gw_target, gw_stream) = router_a
        .open_stream("beta-box-worker", "terminal", "attach", Some(json!({})))
        .expect("open_stream fallback to gateway");
    assert_eq!(gw_target, RouteTarget::Gateway);
    let env = gw_rx
        .recv_timeout(Duration::from_secs(2))
        .expect("gateway envelope");
    assert_eq!(env.dest.host, "beta-box-worker");
    assert_eq!(env.dest.port, "secure");
    gw_stream.close();

    let _ = router_b.revoke_by_grant_id("grant-stream-w2w");
    let _ = th_a.join();
    let _ = th_b.join();
}

#[test]
fn rpc_reply_enforces_source_host_and_port_binding() {
    let router = Arc::new(EndpointRouter::new("alpha-worker"));
    let remote = EndpointRouter::new("beta-worker");
    authorize(&router, &remote, &["artifact"]);
    let (gw_tx, gw_rx) = mpsc::channel();
    let link_id = router.set_gateway(gw_tx, Arc::new(|| {}));

    let r_call = Arc::clone(&router);
    let call_thread = std::thread::spawn(move || {
        r_call.call_rpc(
            "beta-worker",
            "artifact",
            "artifact.stat",
            None,
            Duration::from_secs(2),
        )
    });

    let outbound = gw_rx
        .recv_timeout(Duration::from_secs(2))
        .expect("outbound rpc request");
    let (outbound, _, _) = remote.open_secure(outbound).unwrap();
    let outbound = outbound.expect("inner rpc request");
    let req_id = match outbound.packet {
        Packet::Rpc(RpcPacket::Request { id, .. }) => id,
        other => panic!("expected Rpc Request, got {other:?}"),
    };

    // Wrong host must be rejected.
    assert!(!router.resolve_rpc_reply(
        link_id,
        &Address {
            host: "evil-worker".to_string(),
            port: "artifact".to_string(),
        },
        &RpcPacket::Reply {
            id: req_id.clone(),
            message: Some(json!({ "spoofed": true })),
        },
    ));
    // Wrong port must be rejected.
    assert!(!router.resolve_rpc_reply(
        link_id,
        &Address {
            host: "beta-worker".to_string(),
            port: "terminal".to_string(),
        },
        &RpcPacket::Reply {
            id: req_id.clone(),
            message: Some(json!({ "spoofed": true })),
        },
    ));
    // Same logical address on a different link cannot complete the call.
    assert!(!router.resolve_rpc_reply(
        link_id + 1,
        &Address {
            host: "beta-worker".into(),
            port: "artifact".into()
        },
        &RpcPacket::Reply {
            id: req_id.clone(),
            message: Some(json!({"wrongLink": true}))
        },
    ));
    // Exact (host, port) succeeds.
    assert!(router.resolve_rpc_reply(
        link_id,
        &Address {
            host: "beta-worker".to_string(),
            port: "artifact".to_string(),
        },
        &RpcPacket::Reply {
            id: req_id,
            message: Some(json!({ "ok": true })),
        },
    ));

    let (target, value) = call_thread
        .join()
        .expect("join")
        .expect("call_rpc should succeed");
    assert_eq!(target, RouteTarget::Gateway);
    assert_eq!(value, json!({ "ok": true }));
}

#[test]
fn peer_stream_handle_pins_to_link_and_cancels_on_teardown_without_gateway_leak() {
    let router = Arc::new(EndpointRouter::new("alpha-worker"));
    let remote = EndpointRouter::new("beta-worker");
    authorize(&router, &remote, &["artifact"]);
    let (gw_tx, gw_rx) = mpsc::channel();
    let gateway_id = router.set_gateway(gw_tx, Arc::new(|| {}));

    let (peer_tx, peer_rx) = mpsc::channel();
    let scope = PeerScope {
        grant_id: "g-pin-1".to_string(),
        peer_host: "beta-worker".to_string(),

        expires_at: now_epoch_ms() + 60_000,
    };
    let link_id = router
        .register_peer(scope, peer_tx, Arc::new(|| {}))
        .expect("register peer");

    let (target, mut stream) = router
        .open_stream("beta-worker", "artifact", "pull", None)
        .expect("open stream on direct peer");
    assert_eq!(
        target,
        RouteTarget::Peer {
            grant_id: "g-pin-1".to_string()
        }
    );
    let _open_env = peer_rx
        .recv_timeout(Duration::from_secs(1))
        .expect("open env");
    let source = Address {
        host: "beta-worker".into(),
        port: "artifact".into(),
    };
    let data = crate::transport::packet::StreamPacket::Data {
        id: stream.id().to_string(),
        seq: 1,
        message: Some(json!({"chunk": 1})),
        bytes: None,
    };
    assert!(!router.resolve_stream_packet(gateway_id, &source, &data));
    assert!(router.resolve_stream_packet(link_id, &source, &data));
    assert!(matches!(
        stream.recv(Duration::from_millis(500)).unwrap(),
        crate::transport::packet::StreamPacket::Data { seq: 1, .. }
    ));

    // Revoke peer while peer_rx is STILL alive: send_message must fail IMMEDIATELY
    // via is_link_active(link_id), and waiting receiver must receive Cancel.
    assert!(router.revoke_by_grant_id("g-pin-1"));
    assert!(
        stream.send_message(json!({ "chunk": 0 })).is_err(),
        "send on revoked pinned link must fail immediately even before peer_rx drops"
    );
    drop(peer_rx);

    // Waiting receiver must be notified immediately with Cancel (not hang until timeout).
    let packet = stream
        .recv(Duration::from_millis(500))
        .expect("cancel packet on link teardown");
    match packet {
        crate::transport::packet::StreamPacket::Cancel {
            error: Some(err), ..
        } => {
            assert_eq!(err.code.as_deref(), Some("transport.linkClosed"));
        }
        other => panic!("expected Cancel on link teardown, got {other:?}"),
    }

    // Subsequent send must fail explicitly and MUST NOT silently leak onto Control Gateway.
    assert!(stream.send_message(json!({ "chunk": 1 })).is_err());
    assert!(
        gw_rx.try_recv().is_err(),
        "pinned direct stream must never silently spill Data frames onto gateway"
    );
    stream.close();
}

#[test]
fn pending_dials_are_actively_reaped_upon_ttl_expiry() {
    let router = Arc::new(EndpointRouter::new("alpha-worker"));
    router.set_pending_dial_ttl_for_test(Duration::from_millis(50));

    let (_offer_sdp, handle) =
        webrtc_bridge::dial_in_process(&[], &[], &[]).expect("dial_in_process");
    let _dial_id = router
        .store_pending_dial(handle)
        .expect("store_pending_dial");
    assert_eq!(router.pending_dial_count(), 1);

    // Wait for background reaper without calling store/take/cancel.
    let deadline = std::time::Instant::now() + Duration::from_secs(2);
    while router.pending_dial_count() > 0 && std::time::Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(20));
    }
    assert_eq!(
        router.pending_dial_count(),
        0,
        "expired pending dial should be actively reaped without subsequent operations"
    );
}

#[test]
fn peer_accept_offer_synchronously_rejects_expired_wrong_host_and_revoked_grants() {
    let (_dir, ctx) = test_context("gamma-box");
    let (events_tx, events_rx) = mpsc::channel();
    let secret = format!(
        "{}{}",
        generate_peer_nonce().unwrap(),
        generate_peer_nonce().unwrap()
    );

    let send_accept = |id: &str, grant: Value| {
        crate::transport::endpoint::rpc::dispatch_rpc(
            Address {
                host: "control".to_string(),
                port: "peer".to_string(),
            },
            Address {
                host: "gamma-box-worker".to_string(),
                port: "peer".to_string(),
            },
            RpcPacket::Request {
                id: id.to_string(),
                method: "peer.acceptOffer".to_string(),
                message: Some(json!({
                    "offerSdp": "v=0-fake",
                    "grant": grant,
                })),
            },
            &events_tx,
            &ctx,
            0,
            None,
        )
        .expect("dispatch_rpc");
        match events_rx
            .recv_timeout(Duration::from_secs(2))
            .expect("rpc response")
        {
            crate::transport::endpoint::EndpointEvent::Outbound(env) => match env.packet {
                Packet::Rpc(RpcPacket::Error { error, .. }) => error.code,
                other => panic!("expected Rpc Error for {id}, got {other:?}"),
            },
            _ => panic!("expected Outbound event"),
        }
    };

    // 1. Expired grant rejected synchronously before opening UDP socket.
    assert_eq!(
        send_accept(
            "expired",
            json!({
                "grantId": "g-exp",
                "initiatorHost": "tui-1",
                "targetHost": "gamma-box-worker",
                "allowedPorts": ["terminal"],
                "expiresAt": 1,
                "sessionSecret": secret,
            }),
        )
        .as_deref(),
        Some("peer.grantExpired")
    );

    // 2. Wrong targetHost rejected synchronously.
    assert_eq!(
        send_accept(
            "wrong-host",
            json!({
                "grantId": "g-wrong",
                "initiatorHost": "tui-1",
                "targetHost": "other-worker",
                "allowedPorts": ["terminal"],
                "expiresAt": now_epoch_ms() + 60_000,
                "sessionSecret": secret,
            }),
        )
        .as_deref(),
        Some("peer.invalidGrant")
    );

    // 3. Pre-revoked grant rejected synchronously.
    ctx.peer_router.revoke_by_grant_id("g-revoked");
    assert_eq!(
        send_accept(
            "revoked",
            json!({
                "grantId": "g-revoked",
                "initiatorHost": "tui-1",
                "targetHost": "gamma-box-worker",
                "allowedPorts": ["terminal"],
                "expiresAt": now_epoch_ms() + 60_000,
                "sessionSecret": secret,
            }),
        )
        .as_deref(),
        Some("peer.grantRevoked")
    );

    // 4. Liveness ping exemption requires both source.port and dest.port == "transport".
    assert!(!crate::transport::endpoint::peer::is_peer_liveness_ping(
        &Envelope {
            source: Address {
                host: "tui-1".to_string(),
                port: "core".to_string(),
            },
            dest: Address {
                host: "gamma-box-worker".to_string(),
                port: "transport".to_string(),
            },
            packet: Packet::Rpc(RpcPacket::Reply {
                id: "r-1".to_string(),
                message: None,
            }),
        }
    ));
}

#[test]
fn revoked_grants_use_fifo_eviction_preserving_recent_revocations() {
    let router = EndpointRouter::new("alpha-worker");

    for index in 0..1005 {
        router.revoke_by_grant_id(&format!("grant-{index}"));
    }
    // Re-revoking an already-revoked grant must not cause extra FIFO evictions.
    router.revoke_by_grant_id("grant-1004");

    for index in 0..5 {
        assert!(
            !router.is_grant_revoked(&format!("grant-{index}")),
            "oldest grant-{index} should have been evicted by FIFO cap"
        );
    }
    for index in 5..1005 {
        assert!(
            router.is_grant_revoked(&format!("grant-{index}")),
            "recent grant-{index} must remain revoked"
        );
    }
}

#[test]
fn is_link_active_returns_false_for_expired_peer_slot() {
    let router = EndpointRouter::new("alpha-worker");
    let (expired_tx, _expired_rx) = mpsc::channel();
    let expired_link_id = router
        .register_peer(
            PeerScope {
                grant_id: "g-expired".to_string(),
                peer_host: "expired-worker".to_string(),
                expires_at: 1,
            },
            expired_tx,
            Arc::new(|| {}),
        )
        .expect("register expired peer");
    assert!(
        !router.is_link_active(expired_link_id),
        "expired peer link must not report active"
    );

    let (active_tx, _active_rx) = mpsc::channel();
    let active_link_id = router
        .register_peer(
            PeerScope {
                grant_id: "g-active".to_string(),
                peer_host: "active-worker".to_string(),
                expires_at: now_epoch_ms() + 60_000,
            },
            active_tx,
            Arc::new(|| {}),
        )
        .expect("register active peer");
    assert!(router.is_link_active(active_link_id));
}

#[test]
fn call_rpc_to_local_host_fails_fast_instead_of_timing_out() {
    let router = EndpointRouter::new("alpha-worker");
    let started = std::time::Instant::now();
    let err = router
        .call_rpc(
            "alpha-worker",
            "artifact",
            "artifact.list",
            None,
            Duration::from_secs(5),
        )
        .expect_err("call_rpc to local host must be rejected");
    assert!(
        started.elapsed() < Duration::from_secs(1),
        "local call_rpc should fail fast rather than waiting for timeout"
    );
    assert!(
        err.contains("local host"),
        "unexpected error message: {err}"
    );
}

#[test]
fn authenticated_peer_renews_and_revokes_operation_lease_across_ports() {
    use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
    use ring::{
        rand::SystemRandom,
        signature::{ECDSA_P256_SHA256_FIXED_SIGNING, EcdsaKeyPair, KeyPair},
    };

    let (dir, ctx) = test_context("target-worker");
    let workspace = dir.path().join("workspace");
    std::fs::create_dir(&workspace).unwrap();

    let peer_a = EndpointRouter::new("peer-a");
    let peer_b = EndpointRouter::new("peer-b");
    let rng = SystemRandom::new();
    let doc = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &rng).unwrap();
    let signer =
        EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, doc.as_ref(), &rng).unwrap();
    let authority = URL_SAFE_NO_PAD.encode(signer.public_key().as_ref());
    let target_key = ctx.peer_router.configure_trust(&authority).unwrap();
    let peer_a_key = peer_a.configure_trust(&authority).unwrap();
    let peer_b_key = peer_b.configure_trust(&authority).unwrap();
    let issue = |peer_host: &str, peer_key: &str| {
        let grant_id = uuid::Uuid::new_v4().to_string();
        let claims = json!({
            "grantId": grant_id,
            "initiatorHost": peer_host,
            "targetHost": ctx.peer_router.local_host(),
            "initiatorKey": peer_key,
            "targetKey": target_key,
            "allowedPorts": ["artifact", "core"],
            "expiresAt": now_epoch_ms() + 60_000,
        });
        let header = URL_SAFE_NO_PAD.encode(br#"{"alg":"ES256","typ":"devshell-peer-v1"}"#);
        let signed = format!(
            "{header}.{}",
            URL_SAFE_NO_PAD.encode(serde_json::to_vec(&claims).unwrap())
        );
        let signature = signer.sign(&rng, signed.as_bytes()).unwrap();
        ctx.peer_router
            .install_credential(&format!(
                "{signed}.{}",
                URL_SAFE_NO_PAD.encode(signature.as_ref())
            ))
            .unwrap();
        grant_id
    };
    let cred_a1 = issue("peer-a", &peer_a_key);
    let cred_a2 = issue("peer-a", &peer_a_key);
    let cred_b = issue("peer-b", &peer_b_key);

    let (events, receiver) = mpsc::channel();
    let call = |host: &str, port: &str, id: &str, method: &str, message: Value, cred: &str| {
        dispatch_rpc(
            Address {
                host: host.into(),
                port: port.into(),
            },
            Address {
                host: "target-worker".into(),
                port: port.into(),
            },
            RpcPacket::Request {
                id: id.into(),
                method: method.into(),
                message: Some(message),
            },
            &events,
            &ctx,
            1,
            Some(cred),
        )
        .unwrap();
        let crate::transport::endpoint::EndpointEvent::Outbound(Envelope {
            packet: Packet::Rpc(packet),
            ..
        }) = receiver.recv_timeout(Duration::from_secs(2)).unwrap()
        else {
            panic!("expected RPC response");
        };
        packet
    };

    let payload = b"peer-cross-port-lease";
    let begin = call(
        "peer-a",
        "artifact",
        "begin-1",
        "artifact.receive.begin",
        json!({
            "workspace": workspace,
            "targetPath": "./peer-lease.bin",
            "operationLeaseId": "peer-lease-1",
            "leaseTtlMs": 60_000,
            "descriptor": {
                "type": "file",
                "name": "peer-lease.bin",
                "mediaType": "application/octet-stream",
                "payloadBytes": payload.len(),
                "payloadBlake3": blake3::hash(payload).to_hex().to_string(),
            }
        }),
        &cred_a1,
    );
    assert!(matches!(begin, RpcPacket::Reply { .. }), "{begin:?}");

    // Same peer + credential renewing from core port succeeds.
    let renew = call(
        "peer-a",
        "core",
        "renew-core",
        "worker.operationLease.renew",
        json!({ "leaseId": "peer-lease-1", "ttlMs": 60_000 }),
        &cred_a1,
    );
    assert!(matches!(renew, RpcPacket::Reply { .. }), "{renew:?}");

    // Different credential on same host or different peer host is denied.
    for (host, cred, id) in [
        ("peer-a", cred_a2.as_str(), "deny-cred"),
        ("peer-b", cred_b.as_str(), "deny-host"),
    ] {
        let denied = call(
            host,
            "core",
            id,
            "worker.operationLease.renew",
            json!({ "leaseId": "peer-lease-1", "ttlMs": 60_000 }),
            cred,
        );
        match denied {
            RpcPacket::Error { error, .. } => {
                assert_eq!(error.code.as_deref(), Some("permission_denied"));
            }
            other => panic!("expected permission_denied for {host}/{cred}, got {other:?}"),
        }
    }

    // Same peer + credential revoking from core port succeeds.
    let revoke = call(
        "peer-a",
        "core",
        "revoke-core",
        "worker.operationLease.revoke",
        json!({ "leaseId": "peer-lease-1" }),
        &cred_a1,
    );
    match revoke {
        RpcPacket::Reply {
            message: Some(val), ..
        } => assert_eq!(val["revoked"], true),
        other => panic!("expected revoke reply, got {other:?}"),
    }
}

use std::collections::{HashMap, VecDeque};
#[cfg(unix)]
use std::io::{Read, Write};
#[cfg(unix)]
use std::net::Shutdown;
use std::sync::Arc;
use std::sync::mpsc;
#[cfg(unix)]
use std::thread;
use std::time::Duration;

use crate::capability::artifact::payload::ArtifactPayloadStore;
use crate::capability::artifact::receive::ArtifactReceiveStore;
use crate::capability::artifact::store::ArtifactStore;
use crate::capability::artifact::stream::ArtifactStreamFactory;
use crate::capability::rpc::notification::WorkerNotificationQueue;
use crate::capability::rpc::router::RpcRouter;
use crate::instance::runtime::{PlatformInfo, WorkerRuntimeContext};
use crate::instance::sandbox::SecurityMode;
use crate::instance::storage::ExtensionResourceStore;
use crate::instance::{InstanceName, build_config};
use crate::tool::ToolRegistry;
use crate::transport::envelope::{Address, Envelope, EnvelopeDecoder, encode as encode_envelope};
use crate::transport::frame::{Frame, FrameDecoder, FrameProtocol, FrameRole, encode_frame};
#[cfg(unix)]
use crate::transport::packet::stream::ExecService;
use crate::transport::packet::{Packet, RpcPacket, StreamPacket};

use crate::transport::endpoint::output_budget::{OUTPUT_BUFFER_BYTES, OutputBudget};
use crate::transport::endpoint::rpc::dispatch_rpc;
use crate::transport::endpoint::stream::{
    ActiveStream, ByteService, STREAM_INPUT_QUEUE_CAPACITY, StreamInputCommand, StreamKey,
    StreamToken, complete_stream_open, dispatch_stream, fail_stream, message_stream_envelope,
    spawn_stream_input,
};
use crate::transport::endpoint::{
    ENVELOPE_SERVICE, EndpointContext, EndpointError, EndpointEvent, NOTIFICATION_PENDING_BYTES,
    RECEIVE_WINDOW, drain_notification_queue, flush_output, queue_envelope, serve,
};

pub(crate) fn context(path: &std::path::Path) -> EndpointContext {
    context_with_router(path).0
}

fn context_with_router(path: &std::path::Path) -> (EndpointContext, Arc<RpcRouter>) {
    let instance = InstanceName::parse("endpoint-fixture").unwrap();
    let artifacts = ArtifactStore::new(path.join("artifacts")).unwrap();
    let payloads = ArtifactPayloadStore::new(path.join("payloads"), artifacts).unwrap();
    let receives = ArtifactReceiveStore::new(path.join("receives")).unwrap();
    let runtime = WorkerRuntimeContext {
        instance: instance.clone(),
        platform: PlatformInfo {
            os: std::env::consts::OS,
            arch: std::env::consts::ARCH,
        },
        security_mode: SecurityMode::Disabled,
        worker_sha256: None,
    };
    let router = Arc::new(RpcRouter::new(
        build_config(&instance).unwrap(),
        runtime,
        Arc::new(ToolRegistry::new()),
        Arc::clone(&payloads),
        Arc::clone(&receives),
        Arc::new(ExtensionResourceStore::new(path.join("resources"))),
    ));
    (
        EndpointContext::new(
            instance.as_str(),
            Arc::clone(&router) as Arc<dyn devshell_worker_core::rpc::RpcDispatcher>,
        )
        .with_stream_factory(ArtifactStreamFactory::new(payloads, receives)),
        router,
    )
}

fn address(port: &str) -> Address {
    Address {
        host: "endpoint-fixture-worker".to_string(),
        port: port.to_string(),
    }
}

#[test]
fn failed_artifact_writer_tolerates_in_flight_data_before_and_after_failure_dispatch() {
    for failure_first in [false, true] {
        let root = crate::testing::temp_dir();
        let context = context(root.path());
        let (events, receiver) = mpsc::channel();
        let (input, commands) = mpsc::sync_channel(STREAM_INPUT_QUEUE_CAPACITY);
        // A receive removed by its owner is a real artifact write failure.
        // No socket, disk-full simulation, timing sleep or fake writer.
        let receive_id = uuid::Uuid::new_v4().to_string();
        let mut service = ByteService::open(
            "artifact",
            "receive.write",
            Some(serde_json::json!({
                "receiveId": receive_id,
                "offsetBytes": 0
            })),
            &context,
        )
        .unwrap();
        let stream_input = service.take_input().unwrap();
        let token = StreamToken::new(StreamKey::new(
            "failed",
            address("artifact"),
            address("artifact"),
        ));
        let active = ActiveStream {
            credential_id: None,
            generation: Arc::clone(&token.generation),
            service,
            input,
            source: address("artifact"),
            dest: address("artifact"),
            output_budget: Arc::new(OutputBudget::default()),
            recv_seq: 0,
            send_seq: 0,
            output_eof: true,
        };
        spawn_stream_input(token.clone(), stream_input, commands, events.clone());
        let mut streams = HashMap::from([(token.key, active)]);
        let data = |seq| StreamPacket::Data {
            id: "failed".into(),
            seq,
            message: None,
            bytes: Some(vec![1, 2, 3]),
        };
        dispatch_stream(
            address("artifact"),
            address("artifact"),
            data(1),
            &mut streams,
            &events,
            &context,
            None,
            None,
            None,
        )
        .unwrap();
        let EndpointEvent::StreamFailed { id, error } =
            receiver.recv_timeout(Duration::from_secs(2)).unwrap()
        else {
            panic!("expected actual artifact writer failure");
        };
        let stream_error = error.clone().into_stream_error();
        assert!(
            stream_error.code.is_some(),
            "structured artifact error must preserve code on StreamError"
        );
        let mut pending = VecDeque::new();
        // Keep an unrelated reply in flight while the failure is handled.
        dispatch_rpc(
            address("transport"),
            address("transport"),
            RpcPacket::Request {
                id: "sibling".into(),
                method: "transport.peer.promote".into(),
                message: None,
            },
            &events,
            &context,
            0,
            None,
        )
        .unwrap();
        if failure_first {
            fail_stream(id.clone(), error.clone(), &mut streams, |e| {
                queue_envelope(&mut pending, e)
            })
            .unwrap();
        }
        dispatch_stream(
            address("artifact"),
            address("artifact"),
            data(2),
            &mut streams,
            &events,
            &context,
            None,
            None,
            None,
        )
        .unwrap();
        dispatch_stream(
            address("artifact"),
            address("artifact"),
            StreamPacket::Fin {
                id: "failed".into(),
            },
            &mut streams,
            &events,
            &context,
            None,
            None,
            None,
        )
        .unwrap();
        if !failure_first {
            fail_stream(id, error, &mut streams, |e| queue_envelope(&mut pending, e)).unwrap();
        }
        // Drain duplicate writer-queue failure events and the sibling reply
        // using the same production failure handler as serve().
        let mut replied = false;
        while !replied {
            let event = receiver.recv_timeout(Duration::from_secs(2)).unwrap();
            match event {
                EndpointEvent::StreamFailed { id, error } => {
                    fail_stream(id, error, &mut streams, |e| queue_envelope(&mut pending, e))
                        .unwrap()
                }
                EndpointEvent::Outbound(envelope) => {
                    assert!(
                        matches!(&envelope.packet, Packet::Rpc(RpcPacket::Reply { id, .. }) if id == "sibling")
                    );
                    queue_envelope(&mut pending, envelope).unwrap();
                    replied = true;
                }
                _ => panic!("unexpected event"),
            }
        }
        assert!(replied);
        assert!(streams.is_empty());
        let decoded: Vec<_> = pending
            .iter()
            .flat_map(|item| EnvelopeDecoder::default().push(&item.data).unwrap())
            .collect();
        let cancels: Vec<_> = decoded
            .iter()
            .filter_map(|e| match &e.packet {
                Packet::Stream(StreamPacket::Cancel { id, error }) if id == "failed" => {
                    Some(error.as_ref())
                }
                _ => None,
            })
            .collect();
        assert_eq!(cancels.len(), 1);
        assert!(cancels[0].and_then(|e| e.code.as_deref()).is_some());
        assert!(decoded.iter().any(
            |e| matches!(&e.packet, Packet::Rpc(RpcPacket::Reply { id, .. }) if id == "sibling")
        ));
    }
}

#[test]
fn artifact_payload_open_error_preserves_structured_stream_error() {
    let root = crate::testing::temp_dir();
    let context = context(root.path());
    let (events, receiver) = mpsc::channel();
    let mut streams = HashMap::new();
    dispatch_stream(
        address("artifact"),
        address("artifact"),
        StreamPacket::Open {
            id: "missing-payload".into(),
            name: "payload.read".into(),
            message: Some(serde_json::json!({
                "payloadId": uuid::Uuid::new_v4().to_string(),
                "offsetBytes": 0,
                "maxBytes": 1024
            })),
        },
        &mut streams,
        &events,
        &context,
        None,
        None,
        None,
    )
    .unwrap();
    let EndpointEvent::StreamOpened { id, result, input } =
        receiver.recv_timeout(Duration::from_secs(1)).unwrap()
    else {
        panic!("expected asynchronous StreamOpened");
    };
    complete_stream_open(&id, result, input, &mut streams, &events).unwrap();
    let EndpointEvent::StreamFailed { id, error } =
        receiver.recv_timeout(Duration::from_secs(1)).unwrap()
    else {
        panic!("expected StreamFailed with structured error");
    };
    let mut pending = VecDeque::new();
    fail_stream(id, error, &mut streams, |e| queue_envelope(&mut pending, e)).unwrap();
    let decoded = EnvelopeDecoder::default()
        .push(&pending.pop_front().unwrap().data)
        .unwrap();
    let Packet::Stream(StreamPacket::Cancel {
        id,
        error: Some(error),
    }) = &decoded[0].packet
    else {
        panic!("expected Stream Cancel with structured error");
    };
    assert_eq!(id, "missing-payload");
    assert_eq!(error.code.as_deref(), Some("artifact.payloadNotFound"));
    assert_eq!(error.retryable, Some(false));
}

#[cfg(unix)]
#[test]
fn failed_artifact_writer_keeps_serve_channel_and_sibling_rpc_alive() {
    use std::os::unix::net::UnixStream;
    let root = crate::testing::temp_dir();
    let context = context(root.path());
    let (mut peer, socket) = UnixStream::pair().unwrap();
    peer.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
    let input = socket.try_clone().unwrap();
    let serving = thread::spawn(move || serve(input, socket, context));
    let mut wire = encode_frame(&Frame::Open {
        stream_id: 1,
        service: ENVELOPE_SERVICE.into(),
        metadata: Vec::new(),
        receive_window: 1024 * 1024,
    })
    .unwrap();
    let packets = vec![
        Packet::Stream(StreamPacket::Open {
            id: "failed".into(),
            name: "receive.write".into(),
            message: Some(
                serde_json::json!({"receiveId": uuid::Uuid::new_v4().to_string(), "offsetBytes": 0}),
            ),
        }),
        Packet::Stream(StreamPacket::Data {
            id: "failed".into(),
            seq: 1,
            bytes: Some(vec![1]),
            message: None,
        }),
        Packet::Stream(StreamPacket::Data {
            id: "failed".into(),
            seq: 2,
            bytes: Some(vec![2]),
            message: None,
        }),
        Packet::Stream(StreamPacket::Fin {
            id: "failed".into(),
        }),
    ];
    for packet in packets {
        let envelope = Envelope {
            source: Address {
                host: "endpoint-fixture".into(),
                port: "artifact".into(),
            },
            dest: address("artifact"),
            packet,
        };
        wire.extend(
            encode_frame(&Frame::Data {
                stream_id: 1,
                data: encode_envelope(&envelope).unwrap(),
            })
            .unwrap(),
        );
    }
    peer.write_all(&wire).unwrap();
    let mut frame_decoder = FrameDecoder::default();
    let mut envelope_decoder = EnvelopeDecoder::default();
    let mut buffer = [0; 4096];
    let mut cancelled = false;
    while !cancelled {
        let read = peer.read(&mut buffer).unwrap();
        assert!(read > 0, "writer failure must not close the channel");
        for frame in frame_decoder.push(&buffer[..read]).unwrap() {
            if let Frame::Data { data, .. } = frame {
                for envelope in envelope_decoder.push(&data).unwrap() {
                    if matches!(envelope.packet, Packet::Stream(StreamPacket::Cancel { id, .. }) if id == "failed")
                    {
                        cancelled = true;
                    }
                }
            }
        }
    }
    // Failure is now known to have retired the stream. More DATA/FIN may
    // still be in flight, and must not prevent an unrelated reply.
    for packet in [
        Packet::Stream(StreamPacket::Data {
            id: "failed".into(),
            seq: 3,
            bytes: Some(vec![3]),
            message: None,
        }),
        Packet::Stream(StreamPacket::Fin {
            id: "failed".into(),
        }),
        Packet::Rpc(RpcPacket::Request {
            id: "sibling".into(),
            method: "transport.peer.promote".into(),
            message: None,
        }),
    ] {
        let port = if matches!(&packet, Packet::Rpc(_)) {
            "transport"
        } else {
            "artifact"
        };
        let envelope = Envelope {
            source: Address {
                host: "endpoint-fixture".into(),
                port: port.into(),
            },
            dest: address(port),
            packet,
        };
        peer.write_all(
            &encode_frame(&Frame::Data {
                stream_id: 1,
                data: encode_envelope(&envelope).unwrap(),
            })
            .unwrap(),
        )
        .unwrap();
    }
    let mut replied = false;
    while !replied {
        let read = peer.read(&mut buffer).unwrap();
        assert!(read > 0);
        for frame in frame_decoder.push(&buffer[..read]).unwrap() {
            if let Frame::Data { data, .. } = frame {
                for envelope in envelope_decoder.push(&data).unwrap() {
                    if matches!(envelope.packet, Packet::Rpc(RpcPacket::Reply { id, .. }) if id == "sibling")
                    {
                        replied = true;
                    }
                }
            }
        }
    }
    peer.shutdown(Shutdown::Both).unwrap();
    assert!(serving.join().unwrap().is_ok());
}

#[test]
fn notification_backlog_stays_bounded_at_zero_window_then_resumes() {
    let queue = WorkerNotificationQueue::new(64 * 1024);
    let mut pending = VecDeque::new();
    let mut frame = FrameProtocol::new(FrameRole::Acceptor);
    let mut peer = FrameProtocol::new(FrameRole::Opener);
    let (stream_id, open) = peer.open("envelope".into(), Vec::new(), 1).unwrap();
    frame.accept_frame(open).unwrap();
    frame.accept_open(stream_id, RECEIVE_WINDOW).unwrap();
    let mut wire = Vec::new();
    // Spend the single initial byte. All subsequent drains have zero credit.
    for seq in 1..=500 {
        queue
            .push_lossy_json(&serde_json::json!({
                "method": "terminal.output", "params": {"seq": seq, "dataBase64": "x".repeat(8192)}
            }))
            .unwrap();
        drain_notification_queue("worker", "host", &mut pending, || queue.try_pop()).unwrap();
        flush_output(&mut frame, stream_id, &mut pending, &mut wire).unwrap();
        let bytes: usize = pending.iter().map(|item| item.data.len()).sum();
        assert!(bytes < NOTIFICATION_PENDING_BYTES + 9000);
    }
    assert_eq!(pending.front().unwrap().offset, 1);
    let frozen = pending.iter().map(|item| item.data.len()).sum::<usize>();
    queue
        .push_json(&serde_json::json!({"method": "terminal.exit", "params": {"exitCode": 0}}))
        .unwrap();
    queue
        .push_json(
            &serde_json::json!({"method": "devshell.command.close", "params": {"id": "command"}}),
        )
        .unwrap();
    queue
        .push_lossy_json(&serde_json::json!({"method": "tool.progress", "params": {"sequence": 1}}))
        .unwrap();
    drain_notification_queue("worker", "host", &mut pending, || queue.try_pop()).unwrap();
    assert_eq!(
        pending.iter().map(|item| item.data.len()).sum::<usize>(),
        frozen
    );
    // Restore ample credit, then drain the bounded queue and decode events.
    frame
        .accept_frame(Frame::Window {
            stream_id,
            credit_delta: 1024 * 1024,
        })
        .unwrap();
    flush_output(&mut frame, stream_id, &mut pending, &mut wire).unwrap();
    drain_notification_queue("worker", "host", &mut pending, || queue.try_pop()).unwrap();
    flush_output(&mut frame, stream_id, &mut pending, &mut wire).unwrap();
    assert!(pending.is_empty());
    assert!(queue.try_pop().unwrap().is_none());
    let frames = FrameDecoder::default().push(&wire).unwrap();
    let mut decoder = EnvelopeDecoder::default();
    let mut events = Vec::new();
    for frame in frames {
        if let Frame::Data { data, .. } = frame {
            events.extend(decoder.push(&data).unwrap());
        }
    }
    let events: Vec<_> = events
        .into_iter()
        .map(|envelope| {
            let Packet::Event(event) = envelope.packet else {
                panic!("expected event")
            };
            event
        })
        .collect();
    let sequences: Vec<_> = events
        .iter()
        .filter(|event| event.name == "output")
        .map(|event| event.message.as_ref().unwrap()["seq"].as_u64().unwrap())
        .collect();
    assert_eq!(sequences[0], 1);
    assert_eq!(*sequences.last().unwrap(), 500);
    assert!(sequences.windows(2).any(|pair| pair[1] > pair[0] + 1));
    assert!(events.iter().any(|event| event.name == "exit"));
    assert!(events.iter().any(|event| event.name == "command.close"));
    assert!(events.iter().any(|event| event.name == "progress"));
    // A disconnected endpoint drops all pending encoded allocations. A new
    // endpoint can immediately consume notifications with a fresh budget.
    queue
        .push_lossy_json(&serde_json::json!({"method": "terminal.output", "params": {"seq": 501}}))
        .unwrap();
    drain_notification_queue("worker", "host", &mut pending, || queue.try_pop()).unwrap();
    assert_eq!(pending.len(), 1);
    drop(pending);
    queue
        .push_json(&serde_json::json!({"method": "terminal.exit"}))
        .unwrap();
    let mut replacement = VecDeque::new();
    drain_notification_queue("worker", "host", &mut replacement, || queue.try_pop()).unwrap();
    assert_eq!(replacement.len(), 1);
}

#[test]
fn drain_notification_queue_forwards_terminal_control_and_error() {
    let queue = WorkerNotificationQueue::new(64 * 1024);
    let control_params = serde_json::json!({
        "terminalId": "term-1",
        "generation": "gen-1",
        "humanControl": true
    });
    let error_params = serde_json::json!({
        "terminalId": "term-1",
        "generation": "gen-1",
        "message": "pty write failed"
    });
    queue
        .push_json(&serde_json::json!({
            "method": "terminal.control",
            "params": control_params
        }))
        .unwrap();
    queue
        .push_json(&serde_json::json!({
            "method": "terminal.error",
            "params": error_params
        }))
        .unwrap();

    let mut pending = VecDeque::new();
    drain_notification_queue("worker", "host", &mut pending, || queue.try_pop()).unwrap();
    assert_eq!(pending.len(), 2);

    let mut decoder = EnvelopeDecoder::default();
    let mut envelopes = Vec::new();
    for item in pending {
        envelopes.extend(decoder.push(&item.data).unwrap());
    }
    assert_eq!(envelopes.len(), 2);

    assert_eq!(envelopes[0].source.port, "terminal");
    assert_eq!(envelopes[0].dest.port, "terminal");
    let Packet::Event(ref control_event) = envelopes[0].packet else {
        panic!("expected event packet");
    };
    assert_eq!(control_event.name, "control");
    assert_eq!(control_event.message.as_ref(), Some(&control_params));

    assert_eq!(envelopes[1].source.port, "terminal");
    assert_eq!(envelopes[1].dest.port, "terminal");
    let Packet::Event(ref error_event) = envelopes[1].packet else {
        panic!("expected event packet");
    };
    assert_eq!(error_event.name, "error");
    assert_eq!(error_event.message.as_ref(), Some(&error_params));
}

#[cfg(unix)]
#[test]
fn exec_output_stops_at_byte_budget_until_flush_and_cancel_wakes_reader() {
    let metadata = serde_json::to_vec(&serde_json::json!({
        "executable": "/bin/sh", "args": ["-c", "exec yes output"],
    }))
    .unwrap();
    let service = ExecService::open(&metadata).unwrap();
    let (events, receiver) = mpsc::channel();
    let active = ActiveStream::open(
        "bounded",
        address("process"),
        address("process"),
        ByteService::Exec(service),
        events,
    )
    .unwrap();
    let budget = Arc::clone(&active.output_budget);
    let mut pending = VecDeque::new();
    let mut bytes = 0;
    while bytes < OUTPUT_BUFFER_BYTES {
        let EndpointEvent::StreamData { id, data, credit } =
            receiver.recv_timeout(Duration::from_secs(2)).unwrap()
        else {
            panic!("expected producer output");
        };
        bytes += credit.bytes;
        queue_envelope(
            &mut pending,
            Envelope {
                source: address("process"),
                dest: address("process"),
                packet: Packet::Stream(StreamPacket::Data {
                    id: id.key.id,
                    seq: 1,
                    message: None,
                    bytes: Some(data),
                }),
            },
        )
        .unwrap();
        pending.back_mut().unwrap()._credit = Some(credit);
    }
    assert_eq!(bytes, OUTPUT_BUFFER_BYTES);
    assert!(
        receiver.recv_timeout(Duration::from_millis(100)).is_err(),
        "producer must stop even after events move to pending"
    );
    let mut peer = FrameProtocol::new(FrameRole::Opener);
    let mut frame = FrameProtocol::new(FrameRole::Acceptor);
    let (stream_id, open) = peer.open("envelope".into(), Vec::new(), 1).unwrap();
    frame.accept_frame(open).unwrap();
    frame.accept_open(stream_id, RECEIVE_WINDOW).unwrap();
    let mut wire = Vec::new();
    flush_output(&mut frame, stream_id, &mut pending, &mut wire).unwrap();
    assert_eq!(pending.front().unwrap().offset, 1);
    assert_eq!(budget.reserved_bytes(), OUTPUT_BUFFER_BYTES);
    assert!(
        receiver.recv_timeout(Duration::from_millis(100)).is_err(),
        "partial Frame write must retain producer credit"
    );
    // Grant only enough credit to finish the first envelope.
    let front = pending.front().unwrap();
    let released = front._credit.as_ref().unwrap().bytes;
    frame
        .accept_frame(Frame::Window {
            stream_id,
            credit_delta: (front.data.len() - front.offset) as u32,
        })
        .unwrap();
    flush_output(&mut frame, stream_id, &mut pending, &mut wire).unwrap();
    let mut refilled = 0;
    let mut refilled_events = Vec::new();
    while refilled < released {
        let event = receiver.recv_timeout(Duration::from_secs(2)).unwrap();
        let EndpointEvent::StreamData { credit, .. } = &event else {
            panic!("expected refilled producer output");
        };
        refilled += credit.bytes;
        refilled_events.push(event);
    }
    assert_eq!(refilled, released);
    assert_eq!(budget.reserved_bytes(), OUTPUT_BUFFER_BYTES);
    assert!(receiver.recv_timeout(Duration::from_millis(100)).is_err());
    // Stream cancellation/disconnection drops ActiveStream with no Frame credit.
    drop(active);
    // The output thread exits without needing Frame credit or pending drains.
    assert!(matches!(
        receiver.recv_timeout(Duration::from_secs(2)),
        Err(mpsc::RecvTimeoutError::Disconnected)
    ));
    drop(refilled_events);
    drop(pending);
    assert_eq!(budget.reserved_bytes(), 0);
}

#[test]
fn tcp_open_dispatch_registers_pending_stream_and_reports_async_failure() {
    let root = crate::testing::temp_dir();
    let context = context(root.path());
    let (events, receiver) = mpsc::channel();
    let mut streams = HashMap::new();
    dispatch_stream(
        address("network"),
        address("network"),
        StreamPacket::Open {
            id: "invalid".to_string(),
            name: "tcp".to_string(),
            message: Some(serde_json::json!({ "host": "", "port": 22 })),
        },
        &mut streams,
        &events,
        &context,
        None,
        None,
        None,
    )
    .unwrap();
    assert!(matches!(
        &streams[&StreamKey::new("invalid", address("network"), address("network"))].service,
        ByteService::Opening(_)
    ));
    let EndpointEvent::StreamOpened { id, result, input } =
        receiver.recv_timeout(Duration::from_secs(1)).unwrap()
    else {
        panic!("expected asynchronous open completion");
    };
    complete_stream_open(&id, result, input, &mut streams, &events).unwrap();
    let EndpointEvent::StreamFailed { id, error } =
        receiver.recv_timeout(Duration::from_secs(1)).unwrap()
    else {
        panic!("expected asynchronous open failure");
    };
    let mut pending = VecDeque::new();
    fail_stream(id, error, &mut streams, |e| queue_envelope(&mut pending, e)).unwrap();
    assert!(streams.is_empty());
    let decoded = EnvelopeDecoder::default()
        .push(&pending.pop_front().unwrap().data)
        .unwrap();
    assert!(matches!(
        &decoded[0].packet,
        Packet::Stream(StreamPacket::Cancel { id, error: Some(error) })
            if id == "invalid" && error.message.contains("host must not be empty")
    ));
}

#[test]
fn pending_tcp_open_keeps_dispatch_responsive_and_preserves_input_until_cancel() {
    let root = crate::testing::temp_dir();
    let context = context(root.path());
    let (events_tx, events_rx) = mpsc::channel();
    let (release_tx, release_rx) = mpsc::channel();
    let started = std::time::Instant::now();
    // Deterministic SYN-drop fixture: no real socket or SSH service.
    let active = ActiveStream::opening(
        "slow".to_string(),
        address("network"),
        address("network"),
        events_tx.clone(),
        move || {
            release_rx.recv_timeout(Duration::from_secs(2)).unwrap();
            Err(EndpointError::from("fixture connect timeout"))
        },
    );
    assert!(started.elapsed() < Duration::from_millis(500));
    let mut streams = HashMap::from([(
        StreamKey::new("slow", address("network"), address("network")),
        active,
    )]);
    for packet in [
        StreamPacket::Data {
            id: "slow".to_string(),
            seq: 1,
            message: None,
            bytes: Some(b"queued".to_vec()),
        },
        StreamPacket::Fin {
            id: "slow".to_string(),
        },
    ] {
        dispatch_stream(
            address("network"),
            address("network"),
            packet,
            &mut streams,
            &events_tx,
            &context,
            None,
            None,
            None,
        )
        .unwrap();
    }
    dispatch_rpc(
        address("transport"),
        address("transport"),
        RpcPacket::Request {
            id: "ping".to_string(),
            method: "transport.peer.promote".to_string(),
            message: None,
        },
        &events_tx,
        &context,
        0,
        None,
    )
    .unwrap();
    let reply = events_rx.recv_timeout(Duration::from_millis(500)).unwrap();
    assert!(
        matches!(reply, EndpointEvent::Outbound(Envelope { packet: Packet::Rpc(RpcPacket::Reply { id, .. }), .. }) if id == "ping")
    );
    dispatch_stream(
        address("network"),
        address("network"),
        StreamPacket::Cancel {
            id: "slow".to_string(),
            error: None,
        },
        &mut streams,
        &events_tx,
        &context,
        None,
        None,
        None,
    )
    .unwrap();
    assert!(streams.is_empty());
    release_tx.send(()).unwrap();
    let EndpointEvent::StreamOpened { id, result, input } =
        events_rx.recv_timeout(Duration::from_secs(1)).unwrap()
    else {
        panic!("expected open completion");
    };
    assert!(
        matches!(input.try_recv().unwrap(), StreamInputCommand::Data(bytes, _) if bytes.as_slice() == b"queued")
    );
    assert!(matches!(
        input.try_recv().unwrap(),
        StreamInputCommand::Finish
    ));
    // A completion from the cancelled open cannot emit a late error or
    // resurrect the removed Stream.
    complete_stream_open(&id, result, input, &mut streams, &events_tx).unwrap();
    assert!(streams.is_empty());
    assert!(events_rx.try_recv().is_err());
}

#[test]
fn inbound_streams_are_isolated_by_both_addresses_and_wire_id() {
    let root = crate::testing::temp_dir();
    let context = context(root.path());
    let (events, _receiver) = mpsc::channel();
    let local = address("network");
    let a = Address {
        host: "client-a".into(),
        port: "network".into(),
    };
    let b = Address {
        host: "client-b".into(),
        port: "network".into(),
    };
    let other_port = Address {
        host: "client-a".into(),
        port: "other".into(),
    };
    let mut streams = HashMap::new();
    let mut receivers = Vec::new();
    for remote in [&a, &b, &other_port] {
        let key = StreamKey::new("same-id", remote.clone(), local.clone());
        let (input, receiver) = mpsc::sync_channel(STREAM_INPUT_QUEUE_CAPACITY);
        let generation = Arc::new(());
        streams.insert(
            key,
            ActiveStream {
                credential_id: None,
                generation: Arc::clone(&generation),
                service: ByteService::Opening(generation),
                input,
                source: local.clone(),
                dest: remote.clone(),
                output_budget: Arc::new(OutputBudget::default()),
                recv_seq: 0,
                send_seq: 0,
                output_eof: false,
            },
        );
        receivers.push(receiver);
    }
    // A duplicate Open for an existing identity must not replace its session.
    let key_a = StreamKey::new("same-id", a.clone(), local.clone());
    let generation = Arc::clone(&streams[&key_a].generation);
    dispatch_stream(
        a.clone(),
        local.clone(),
        StreamPacket::Open {
            id: "same-id".into(),
            name: "tcp".into(),
            message: None,
        },
        &mut streams,
        &events,
        &context,
        None,
        None,
        None,
    )
    .unwrap();
    assert!(Arc::ptr_eq(&streams[&key_a].generation, &generation));
    for (index, remote) in [&a, &b, &other_port].into_iter().enumerate() {
        dispatch_stream(
            remote.clone(),
            local.clone(),
            StreamPacket::Data {
                id: "same-id".into(),
                seq: 1,
                message: None,
                bytes: Some(vec![index as u8]),
            },
            &mut streams,
            &events,
            &context,
            None,
            None,
            None,
        )
        .unwrap();
    }
    for (index, receiver) in receivers.iter().enumerate() {
        assert!(
            matches!(receiver.try_recv(), Ok(StreamInputCommand::Data(bytes, _)) if bytes == vec![index as u8])
        );
        assert!(receiver.try_recv().is_err());
    }
    dispatch_stream(
        a.clone(),
        address("artifact"),
        StreamPacket::Close {
            id: "same-id".into(),
            message: None,
        },
        &mut streams,
        &events,
        &context,
        None,
        None,
        None,
    )
    .unwrap();
    assert_eq!(streams.len(), 3);
    dispatch_stream(
        b,
        local,
        StreamPacket::Cancel {
            id: "same-id".into(),
            error: None,
        },
        &mut streams,
        &events,
        &context,
        None,
        None,
        None,
    )
    .unwrap();
    assert_eq!(streams.len(), 2);
    assert!(streams.contains_key(&key_a));
}

#[test]
fn late_open_completion_cannot_replace_a_new_stream_with_the_same_id() {
    let (events, receiver) = mpsc::channel();
    let old_generation = Arc::new(());
    let new_generation = Arc::new(());
    let (input, input_rx) = mpsc::sync_channel(STREAM_INPUT_QUEUE_CAPACITY);
    let key = StreamKey::new("reused", address("network"), address("network"));
    let mut streams = HashMap::from([(
        key.clone(),
        ActiveStream {
            credential_id: None,
            generation: Arc::clone(&new_generation),
            service: ByteService::Opening(Arc::clone(&new_generation)),
            input,
            output_budget: Arc::new(OutputBudget::default()),
            source: address("network"),
            dest: address("network"),
            recv_seq: 0,
            send_seq: 0,
            output_eof: false,
        },
    )]);
    complete_stream_open(
        &StreamToken {
            key: key.clone(),
            generation: old_generation,
        },
        Err(EndpointError::from("old timeout")),
        input_rx,
        &mut streams,
        &events,
    )
    .unwrap();
    assert!(
        matches!(&streams[&key].service, ByteService::Opening(generation) if Arc::ptr_eq(generation, &new_generation))
    );
    assert!(receiver.try_recv().is_err());
    let stale = StreamToken::new(key.clone());
    let mut pending = VecDeque::new();
    fail_stream(
        stale.clone(),
        EndpointError::from("stale failure"),
        &mut streams,
        |e| queue_envelope(&mut pending, e),
    )
    .unwrap();
    assert!(pending.is_empty());
    assert!(
        message_stream_envelope(
            &mut streams,
            &stale,
            StreamPacket::Close {
                id: key.id.clone(),
                message: None,
            }
        )
        .is_none()
    );
    assert!(Arc::ptr_eq(&streams[&key].generation, &new_generation));
}

#[cfg(unix)]
#[test]
fn idle_endpoint_wakes_immediately_on_notification_without_polling() {
    use std::os::unix::net::UnixStream;

    let root = crate::testing::temp_dir();
    let (context, router) = context_with_router(root.path());
    let (mut peer, socket) = UnixStream::pair().unwrap();
    peer.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
    let input = socket.try_clone().unwrap();
    let serving = thread::spawn(move || serve(input, socket, context));

    // Open the envelope stream and send a management RPC.
    let mut wire = encode_frame(&Frame::Open {
        stream_id: 1,
        service: ENVELOPE_SERVICE.into(),
        metadata: Vec::new(),
        receive_window: 1024 * 1024,
    })
    .unwrap();
    let promote = Envelope {
        source: Address {
            host: "endpoint-fixture".into(),
            port: "transport".into(),
        },
        dest: address("transport"),
        packet: Packet::Rpc(RpcPacket::Request {
            id: "init".into(),
            method: "transport.peer.promote".into(),
            message: None,
        }),
    };
    wire.extend(
        encode_frame(&Frame::Data {
            stream_id: 1,
            data: encode_envelope(&promote).unwrap(),
        })
        .unwrap(),
    );
    peer.write_all(&wire).unwrap();

    let mut frame_decoder = FrameDecoder::default();
    let mut envelope_decoder = EnvelopeDecoder::default();
    let mut buffer = [0u8; 4096];
    let mut promoted = false;
    while !promoted {
        let read = peer.read(&mut buffer).unwrap();
        assert!(read > 0);
        for frame in frame_decoder.push(&buffer[..read]).unwrap() {
            if let Frame::Data { data, .. } = frame {
                for envelope in envelope_decoder.push(&data).unwrap() {
                    if matches!(envelope.packet, Packet::Rpc(RpcPacket::Reply { id, .. }) if id == "init")
                    {
                        promoted = true;
                    }
                }
            }
        }
    }

    // Endpoint is now idle with no active streams (blocking recv()). Push a
    // notification and confirm the waker delivers it promptly.
    router.push_test_notification(serde_json::json!({
        "method": "terminal.exit",
        "params": { "terminalId": "wake-test", "exitCode": 0 }
    }));

    let mut received_exit = false;
    while !received_exit {
        let read = peer.read(&mut buffer).unwrap();
        assert!(read > 0);
        for frame in frame_decoder.push(&buffer[..read]).unwrap() {
            if let Frame::Data { data, .. } = frame {
                for envelope in envelope_decoder.push(&data).unwrap() {
                    if let Packet::Event(event) = envelope.packet
                        && event.name == "exit"
                    {
                        assert_eq!(envelope.dest.host, "endpoint-fixture");
                        received_exit = true;
                    }
                }
            }
        }
    }

    peer.shutdown(Shutdown::Both).unwrap();
    assert!(serving.join().unwrap().is_ok());
}

#[test]
fn invalid_stream_data_cancels_only_offending_stream_without_erroring() {
    struct NoopMessageSession;
    impl crate::transport::endpoint::MessageStreamSession for NoopMessageSession {
        fn on_message(&mut self, _message: serde_json::Value) {}
    }

    let root = crate::testing::temp_dir();
    let context = context(root.path());
    let (events, receiver) = mpsc::channel();
    let remote = Address {
        host: "endpoint-fixture".into(),
        port: "network".into(),
    };
    let local = address("network");

    let mut streams = HashMap::new();
    let mut make_byte_stream = |id: &str| {
        let key = StreamKey::new(id, remote.clone(), local.clone());
        let (input, rx) = mpsc::sync_channel(STREAM_INPUT_QUEUE_CAPACITY);
        let generation = Arc::new(());
        streams.insert(
            key.clone(),
            ActiveStream {
                credential_id: None,
                generation: Arc::clone(&generation),
                service: ByteService::Opening(generation),
                input,
                source: local.clone(),
                dest: remote.clone(),
                output_budget: Arc::new(OutputBudget::default()),
                recv_seq: 0,
                send_seq: 0,
                output_eof: false,
            },
        );
        (key, rx)
    };

    let (bad_seq_key, _bad_seq_rx) = make_byte_stream("bad-seq");
    let (bad_bytes_key, _bad_bytes_rx) = make_byte_stream("bad-bytes");
    let (sibling_key, sibling_rx) = make_byte_stream("sibling");

    let msg_key = StreamKey::new("bad-msg", remote.clone(), local.clone());
    let msg_token = StreamToken::new(msg_key.clone());
    streams.insert(
        msg_key.clone(),
        ActiveStream::message(&msg_token, Box::new(NoopMessageSession)),
    );

    // 1. Out-of-order sequence cancels only `bad-seq` and returns Ok(()).
    dispatch_stream(
        remote.clone(),
        local.clone(),
        StreamPacket::Data {
            id: "bad-seq".into(),
            seq: 2,
            message: None,
            bytes: Some(vec![1]),
        },
        &mut streams,
        &events,
        &context,
        None,
        None,
        None,
    )
    .unwrap();
    assert!(!streams.contains_key(&bad_seq_key));
    let cancel_seq = receiver.recv_timeout(Duration::from_secs(1)).unwrap();
    assert!(matches!(
        cancel_seq,
        EndpointEvent::Outbound(Envelope {
            packet: Packet::Stream(StreamPacket::Cancel { id, error: Some(_) }),
            ..
        }) if id == "bad-seq"
    ));

    // 2. Byte stream DATA missing `bytes` cancels only `bad-bytes` and returns Ok(()).
    dispatch_stream(
        remote.clone(),
        local.clone(),
        StreamPacket::Data {
            id: "bad-bytes".into(),
            seq: 1,
            message: None,
            bytes: None,
        },
        &mut streams,
        &events,
        &context,
        None,
        None,
        None,
    )
    .unwrap();
    assert!(!streams.contains_key(&bad_bytes_key));
    let cancel_bytes = receiver.recv_timeout(Duration::from_secs(1)).unwrap();
    assert!(matches!(
        cancel_bytes,
        EndpointEvent::Outbound(Envelope {
            packet: Packet::Stream(StreamPacket::Cancel { id, error: Some(_) }),
            ..
        }) if id == "bad-bytes"
    ));

    // 3. Message stream DATA missing `message` cancels only `bad-msg` and returns Ok(()).
    dispatch_stream(
        remote.clone(),
        local.clone(),
        StreamPacket::Data {
            id: "bad-msg".into(),
            seq: 1,
            message: None,
            bytes: Some(vec![1]),
        },
        &mut streams,
        &events,
        &context,
        None,
        None,
        None,
    )
    .unwrap();
    assert!(!streams.contains_key(&msg_key));
    let cancel_msg = receiver.recv_timeout(Duration::from_secs(1)).unwrap();
    assert!(matches!(
        cancel_msg,
        EndpointEvent::Outbound(Envelope {
            packet: Packet::Stream(StreamPacket::Cancel { id, error: Some(_) }),
            ..
        }) if id == "bad-msg"
    ));

    // 4. Sibling stream remains healthy and accepts valid DATA.
    assert!(streams.contains_key(&sibling_key));
    dispatch_stream(
        remote,
        local,
        StreamPacket::Data {
            id: "sibling".into(),
            seq: 1,
            message: None,
            bytes: Some(b"ok".to_vec()),
        },
        &mut streams,
        &events,
        &context,
        None,
        None,
        None,
    )
    .unwrap();
    assert!(matches!(
        sibling_rx.try_recv(),
        Ok(StreamInputCommand::Data(bytes, _)) if bytes == b"ok"
    ));
}

#[cfg(unix)]
#[test]
fn invalid_stream_sequence_keeps_serve_link_alive_for_subsequent_rpc() {
    use std::os::unix::net::UnixStream;

    let root = crate::testing::temp_dir();
    let context = context(root.path());
    let (mut peer, socket) = UnixStream::pair().unwrap();
    peer.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
    let input = socket.try_clone().unwrap();
    let serving = thread::spawn(move || serve(input, socket, context));

    let mut wire = encode_frame(&Frame::Open {
        stream_id: 1,
        service: ENVELOPE_SERVICE.into(),
        metadata: Vec::new(),
        receive_window: 1024 * 1024,
    })
    .unwrap();
    for packet in [
        Packet::Stream(StreamPacket::Open {
            id: "bad-seq".into(),
            name: "receive.write".into(),
            message: Some(serde_json::json!({
                "receiveId": uuid::Uuid::new_v4().to_string(),
                "offsetBytes": 0
            })),
        }),
        Packet::Stream(StreamPacket::Data {
            id: "bad-seq".into(),
            seq: 99,
            message: None,
            bytes: Some(vec![1, 2, 3]),
        }),
    ] {
        let envelope = Envelope {
            source: Address {
                host: "endpoint-fixture".into(),
                port: "artifact".into(),
            },
            dest: address("artifact"),
            packet,
        };
        wire.extend(
            encode_frame(&Frame::Data {
                stream_id: 1,
                data: encode_envelope(&envelope).unwrap(),
            })
            .unwrap(),
        );
    }
    peer.write_all(&wire).unwrap();

    let mut frame_decoder = FrameDecoder::default();
    let mut envelope_decoder = EnvelopeDecoder::default();
    let mut buffer = [0u8; 4096];
    let mut cancelled = false;
    while !cancelled {
        let read = peer.read(&mut buffer).unwrap();
        assert!(
            read > 0,
            "invalid stream sequence must not close shared link"
        );
        for frame in frame_decoder.push(&buffer[..read]).unwrap() {
            if let Frame::Data { data, .. } = frame {
                for envelope in envelope_decoder.push(&data).unwrap() {
                    if matches!(
                        envelope.packet,
                        Packet::Stream(StreamPacket::Cancel { id, .. }) if id == "bad-seq"
                    ) {
                        cancelled = true;
                    }
                }
            }
        }
    }

    let sibling_rpc = Envelope {
        source: Address {
            host: "endpoint-fixture".into(),
            port: "transport".into(),
        },
        dest: address("transport"),
        packet: Packet::Rpc(RpcPacket::Request {
            id: "after-bad-seq".into(),
            method: "transport.peer.promote".into(),
            message: None,
        }),
    };
    peer.write_all(
        &encode_frame(&Frame::Data {
            stream_id: 1,
            data: encode_envelope(&sibling_rpc).unwrap(),
        })
        .unwrap(),
    )
    .unwrap();

    let mut replied = false;
    while !replied {
        let read = peer.read(&mut buffer).unwrap();
        assert!(read > 0, "shared link must stay alive for subsequent RPCs");
        for frame in frame_decoder.push(&buffer[..read]).unwrap() {
            if let Frame::Data { data, .. } = frame {
                for envelope in envelope_decoder.push(&data).unwrap() {
                    if matches!(
                        envelope.packet,
                        Packet::Rpc(RpcPacket::Reply { id, .. }) if id == "after-bad-seq"
                    ) {
                        replied = true;
                    }
                }
            }
        }
    }

    peer.shutdown(Shutdown::Both).unwrap();
    assert!(serving.join().unwrap().is_ok());
}

#[test]
fn operation_lease_rpc_routes_on_core_artifact_and_terminal_ports() {
    let root = crate::testing::temp_dir();
    let workspace = root.path().join("workspace");
    std::fs::create_dir(&workspace).unwrap();
    let context = context(root.path());
    let (events, receiver) = mpsc::channel();

    let call = |port: &str, id: &str, method: &str, message: serde_json::Value| {
        dispatch_rpc(
            Address {
                host: "control".into(),
                port: port.into(),
            },
            address(port),
            RpcPacket::Request {
                id: id.into(),
                method: method.into(),
                message: Some(message),
            },
            &events,
            &context,
            0,
            None,
        )
        .unwrap();
        let EndpointEvent::Outbound(Envelope {
            packet: Packet::Rpc(packet),
            ..
        }) = receiver.recv_timeout(Duration::from_secs(2)).unwrap()
        else {
            panic!("expected RPC response");
        };
        packet
    };

    let payload = b"endpoint-lease";
    let begin = call(
        "artifact",
        "begin-1",
        "artifact.receive.begin",
        serde_json::json!({
            "workspace": workspace,
            "targetPath": "./endpoint-lease.bin",
            "operationLeaseId": "ep-lease-1",
            "leaseTtlMs": 60_000,
            "descriptor": {
                "type": "file",
                "name": "endpoint-lease.bin",
                "mediaType": "application/octet-stream",
                "payloadBytes": payload.len(),
                "payloadBlake3": blake3::hash(payload).to_hex().to_string(),
            }
        }),
    );
    assert!(matches!(begin, RpcPacket::Reply { .. }), "{begin:?}");

    // Renew works via worker.operationLease.renew on core, artifact, and terminal ports,
    // as well as artifact.operationLease.renew and terminal.operationLease.renew.
    for (idx, (port, method)) in [
        ("core", "worker.operationLease.renew"),
        ("artifact", "worker.operationLease.renew"),
        ("terminal", "worker.operationLease.renew"),
        ("artifact", "artifact.operationLease.renew"),
        ("terminal", "terminal.operationLease.renew"),
    ]
    .into_iter()
    .enumerate()
    {
        let reply = call(
            port,
            &format!("renew-{idx}"),
            method,
            serde_json::json!({ "leaseId": "ep-lease-1", "ttlMs": 60_000 }),
        );
        assert!(
            matches!(reply, RpcPacket::Reply { .. }),
            "expected Reply for {port}/{method}, got {reply:?}"
        );
    }

    // Revoke via artifact.operationLease.revoke succeeds and returns revoked: true.
    let revoke = call(
        "artifact",
        "revoke-1",
        "artifact.operationLease.revoke",
        serde_json::json!({ "leaseId": "ep-lease-1" }),
    );
    match revoke {
        RpcPacket::Reply {
            message: Some(val), ..
        } => assert_eq!(val["revoked"], true),
        other => panic!("expected revoke reply, got {other:?}"),
    }

    // Subsequent renew returns worker.leaseExpired.
    let after = call(
        "core",
        "renew-after",
        "worker.operationLease.renew",
        serde_json::json!({ "leaseId": "ep-lease-1", "ttlMs": 60_000 }),
    );
    match after {
        RpcPacket::Error { error, .. } => {
            assert_eq!(error.code.as_deref(), Some("worker.leaseExpired"));
        }
        other => panic!("expected leaseExpired error, got {other:?}"),
    }
}

#[test]
fn message_stream_open_is_async_and_buffers_early_messages() {
    use std::sync::Mutex;

    struct BlockingMessageSession {
        received: Arc<Mutex<Vec<serde_json::Value>>>,
        fin: Arc<std::sync::atomic::AtomicBool>,
    }
    impl crate::transport::endpoint::MessageStreamSession for BlockingMessageSession {
        fn on_message(&mut self, message: serde_json::Value) {
            self.received.lock().unwrap().push(message);
        }
        fn on_fin(&mut self) {
            self.fin.store(true, std::sync::atomic::Ordering::SeqCst);
        }
    }
    struct BlockingMessageFactory {
        release: Arc<Mutex<Option<mpsc::Receiver<()>>>>,
        received: Arc<Mutex<Vec<serde_json::Value>>>,
        fin: Arc<std::sync::atomic::AtomicBool>,
    }
    impl crate::transport::endpoint::MessageStreamServiceFactory for BlockingMessageFactory {
        fn handles(&self, port: &str, name: &str) -> bool {
            port == "terminal" && name == "attach"
        }
        fn open(
            &self,
            port: &str,
            name: &str,
            _message: serde_json::Value,
            _sender: crate::transport::endpoint::MessageStreamSender,
            _credential_metadata: Option<&serde_json::Value>,
            _owner: Option<devshell_worker_core::rpc::request::RpcOwner>,
        ) -> Option<Result<Box<dyn crate::transport::endpoint::MessageStreamSession>, EndpointError>>
        {
            if !self.handles(port, name) {
                return None;
            }
            let rx = self.release.lock().unwrap().take().unwrap();
            rx.recv_timeout(Duration::from_secs(2)).unwrap();
            Some(Ok(Box::new(BlockingMessageSession {
                received: Arc::clone(&self.received),
                fin: Arc::clone(&self.fin),
            })))
        }
    }

    let root = crate::testing::temp_dir();
    let (release_tx, release_rx) = mpsc::channel();
    let received = Arc::new(Mutex::new(Vec::new()));
    let fin = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let context =
        context(root.path()).with_message_stream_factory(Arc::new(BlockingMessageFactory {
            release: Arc::new(Mutex::new(Some(release_rx))),
            received: Arc::clone(&received),
            fin: Arc::clone(&fin),
        }));
    let (events_tx, events_rx) = mpsc::channel();
    let mut streams = HashMap::new();
    let started = std::time::Instant::now();
    dispatch_stream(
        address("terminal"),
        address("terminal"),
        StreamPacket::Open {
            id: "slow-msg".into(),
            name: "attach".into(),
            message: Some(serde_json::json!({"terminalId": "t-1"})),
        },
        &mut streams,
        &events_tx,
        &context,
        None,
        None,
        None,
    )
    .unwrap();
    assert!(
        started.elapsed() < Duration::from_millis(200),
        "message stream open must not block dispatch_stream"
    );
    // Early messages and FIN arriving before open finishes are queued in order.
    dispatch_stream(
        address("terminal"),
        address("terminal"),
        StreamPacket::Data {
            id: "slow-msg".into(),
            seq: 1,
            message: Some(serde_json::json!({"name": "input", "data": "ls\n"})),
            bytes: None,
        },
        &mut streams,
        &events_tx,
        &context,
        None,
        None,
        None,
    )
    .unwrap();
    dispatch_stream(
        address("terminal"),
        address("terminal"),
        StreamPacket::Fin {
            id: "slow-msg".into(),
        },
        &mut streams,
        &events_tx,
        &context,
        None,
        None,
        None,
    )
    .unwrap();

    release_tx.send(()).unwrap();
    let EndpointEvent::StreamOpened { id, result, input } =
        events_rx.recv_timeout(Duration::from_secs(2)).unwrap()
    else {
        panic!("expected StreamOpened for async message stream");
    };
    complete_stream_open(&id, result, input, &mut streams, &events_tx).unwrap();
    assert_eq!(
        *received.lock().unwrap(),
        vec![serde_json::json!({"name": "input", "data": "ls\n"})]
    );
    assert!(fin.load(std::sync::atomic::Ordering::SeqCst));
}

#[cfg(unix)]
#[test]
fn slow_stream_input_defers_frame_window_consume_until_writer_finishes() {
    use std::os::unix::net::UnixStream;
    use std::sync::Mutex;

    struct GatedWriter {
        started: mpsc::Sender<()>,
        release: mpsc::Receiver<()>,
    }
    impl crate::transport::endpoint::StreamWriter for GatedWriter {
        fn write(&mut self, _data: &[u8]) -> Result<(), EndpointError> {
            let _ = self.started.send(());
            let _ = self.release.recv_timeout(Duration::from_secs(2));
            Ok(())
        }
    }
    struct EmptyReader;
    impl crate::transport::endpoint::StreamReader for EmptyReader {
        fn read(&mut self, _buffer: &mut [u8]) -> Result<usize, EndpointError> {
            Ok(0)
        }
    }
    struct GatedService {
        writer: Option<GatedWriter>,
    }
    impl crate::transport::endpoint::StreamService for GatedService {
        fn take_input(
            &mut self,
        ) -> Result<Box<dyn crate::transport::endpoint::StreamWriter>, EndpointError> {
            Ok(Box::new(self.writer.take().unwrap()))
        }
        fn take_output(
            &mut self,
        ) -> Result<Box<dyn crate::transport::endpoint::StreamReader>, EndpointError> {
            Ok(Box::new(EmptyReader))
        }
        fn output_complete(&mut self) -> Result<bool, EndpointError> {
            Ok(false)
        }
    }
    struct GatedFactory {
        started: mpsc::Sender<()>,
        release: Arc<Mutex<Option<mpsc::Receiver<()>>>>,
    }
    impl crate::transport::endpoint::StreamServiceFactory for GatedFactory {
        fn open(
            &self,
            port: &str,
            name: &str,
            _message: serde_json::Value,
        ) -> Option<Result<Box<dyn crate::transport::endpoint::StreamService>, EndpointError>>
        {
            if port != "test" || name != "gated" {
                return None;
            }
            Some(Ok(Box::new(GatedService {
                writer: Some(GatedWriter {
                    started: self.started.clone(),
                    release: self.release.lock().unwrap().take().unwrap(),
                }),
            })))
        }
    }

    let root = crate::testing::temp_dir();
    let (started_tx, started_rx) = mpsc::channel();
    let (release_tx, release_rx) = mpsc::channel();
    let context = context(root.path()).with_stream_factory(Arc::new(GatedFactory {
        started: started_tx,
        release: Arc::new(Mutex::new(Some(release_rx))),
    }));
    let (mut peer, socket) = UnixStream::pair().unwrap();
    let input = socket.try_clone().unwrap();
    let serving = thread::spawn(move || serve(input, socket, context));

    // Open envelope stream and wait for initial RECEIVE_WINDOW grant.
    peer.write_all(
        &encode_frame(&Frame::Open {
            stream_id: 1,
            service: ENVELOPE_SERVICE.into(),
            metadata: Vec::new(),
            receive_window: 1024 * 1024,
        })
        .unwrap(),
    )
    .unwrap();
    peer.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
    let mut decoder = FrameDecoder::default();
    let mut buf = [0u8; 4096];
    let mut got_open_win = false;
    while !got_open_win {
        let n = peer.read(&mut buf).unwrap();
        for frame in decoder.push(&buf[..n]).unwrap() {
            if matches!(frame, Frame::Window { credit_delta, .. } if credit_delta == RECEIVE_WINDOW)
            {
                got_open_win = true;
            }
        }
    }

    // Open gated stream and send one DATA chunk.
    let open_env = Envelope {
        source: Address {
            host: "endpoint-fixture".into(),
            port: "test".into(),
        },
        dest: address("test"),
        packet: Packet::Stream(StreamPacket::Open {
            id: "gated-1".into(),
            name: "gated".into(),
            message: None,
        }),
    };
    let open_bytes = encode_envelope(&open_env).unwrap();
    peer.write_all(
        &encode_frame(&Frame::Data {
            stream_id: 1,
            data: open_bytes.clone(),
        })
        .unwrap(),
    )
    .unwrap();
    // Open does not hold input credit, so its WINDOW frame arrives promptly.
    let mut got_open_data_win = false;
    while !got_open_data_win {
        let n = peer.read(&mut buf).unwrap();
        for frame in decoder.push(&buf[..n]).unwrap() {
            if matches!(frame, Frame::Window { credit_delta, .. } if credit_delta == open_bytes.len() as u32)
            {
                got_open_data_win = true;
            }
        }
    }

    let data_env = Envelope {
        source: Address {
            host: "endpoint-fixture".into(),
            port: "test".into(),
        },
        dest: address("test"),
        packet: Packet::Stream(StreamPacket::Data {
            id: "gated-1".into(),
            seq: 1,
            message: None,
            bytes: Some(vec![7u8; 2048]),
        }),
    };
    let data_bytes = encode_envelope(&data_env).unwrap();
    peer.write_all(
        &encode_frame(&Frame::Data {
            stream_id: 1,
            data: data_bytes.clone(),
        })
        .unwrap(),
    )
    .unwrap();

    // Wait until writer has entered write() and is blocked.
    started_rx.recv_timeout(Duration::from_secs(2)).unwrap();

    // While writer is blocked, WINDOW for data_bytes must NOT be returned yet.
    peer.set_read_timeout(Some(Duration::from_millis(120)))
        .unwrap();
    let mut premature_window = false;
    while let Ok(n) = peer.read(&mut buf) {
        if n == 0 {
            break;
        }
        for frame in decoder.push(&buf[..n]).unwrap() {
            if matches!(frame, Frame::Window { credit_delta, .. } if credit_delta == data_bytes.len() as u32)
            {
                premature_window = true;
            }
        }
    }
    assert!(
        !premature_window,
        "Frame WINDOW credit must be deferred while stream input writer is blocked"
    );

    // Unblock writer -> deferred WINDOW credit must now be returned promptly.
    release_tx.send(()).unwrap();
    peer.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
    let mut got_deferred_window = false;
    while !got_deferred_window {
        let n = peer.read(&mut buf).unwrap();
        assert!(n > 0);
        for frame in decoder.push(&buf[..n]).unwrap() {
            if matches!(frame, Frame::Window { credit_delta, .. } if credit_delta == data_bytes.len() as u32)
            {
                got_deferred_window = true;
            }
        }
    }

    peer.shutdown(Shutdown::Both).unwrap();
    assert!(serving.join().unwrap().is_ok());
}

#[cfg(unix)]
#[test]
fn many_tiny_chunks_within_receive_window_succeed_without_queue_full() {
    use std::os::unix::net::UnixStream;
    use std::sync::Mutex;

    struct CollectingGatedWriter {
        started: Option<mpsc::Sender<()>>,
        release: Option<mpsc::Receiver<()>>,
        collected: Arc<Mutex<Vec<u8>>>,
        finished: Arc<std::sync::atomic::AtomicBool>,
    }
    impl crate::transport::endpoint::StreamWriter for CollectingGatedWriter {
        fn write(&mut self, data: &[u8]) -> Result<(), EndpointError> {
            if let Some(started) = self.started.take() {
                let _ = started.send(());
            }
            if let Some(release) = self.release.take() {
                let _ = release.recv_timeout(Duration::from_secs(5));
            }
            self.collected.lock().unwrap().extend_from_slice(data);
            Ok(())
        }
        fn finish(&mut self) -> Result<(), EndpointError> {
            self.finished
                .store(true, std::sync::atomic::Ordering::SeqCst);
            Ok(())
        }
    }
    struct WaitFinishReader {
        finished: Arc<std::sync::atomic::AtomicBool>,
    }
    impl crate::transport::endpoint::StreamReader for WaitFinishReader {
        fn read(&mut self, _buffer: &mut [u8]) -> Result<usize, EndpointError> {
            let deadline = std::time::Instant::now() + Duration::from_secs(5);
            while !self.finished.load(std::sync::atomic::Ordering::SeqCst)
                && std::time::Instant::now() < deadline
            {
                thread::sleep(Duration::from_millis(5));
            }
            Ok(0)
        }
    }
    struct TinyChunkService {
        writer: Option<CollectingGatedWriter>,
        finished: Arc<std::sync::atomic::AtomicBool>,
    }
    impl crate::transport::endpoint::StreamService for TinyChunkService {
        fn take_input(
            &mut self,
        ) -> Result<Box<dyn crate::transport::endpoint::StreamWriter>, EndpointError> {
            Ok(Box::new(self.writer.take().unwrap()))
        }
        fn take_output(
            &mut self,
        ) -> Result<Box<dyn crate::transport::endpoint::StreamReader>, EndpointError> {
            Ok(Box::new(WaitFinishReader {
                finished: Arc::clone(&self.finished),
            }))
        }
    }
    struct TinyChunkFactory {
        started: mpsc::Sender<()>,
        release: Arc<Mutex<Option<mpsc::Receiver<()>>>>,
        collected: Arc<Mutex<Vec<u8>>>,
    }
    impl crate::transport::endpoint::StreamServiceFactory for TinyChunkFactory {
        fn open(
            &self,
            port: &str,
            name: &str,
            _message: serde_json::Value,
        ) -> Option<Result<Box<dyn crate::transport::endpoint::StreamService>, EndpointError>>
        {
            if port != "test" || name != "tiny" {
                return None;
            }
            let finished = Arc::new(std::sync::atomic::AtomicBool::new(false));
            Some(Ok(Box::new(TinyChunkService {
                writer: Some(CollectingGatedWriter {
                    started: Some(self.started.clone()),
                    release: self.release.lock().unwrap().take(),
                    collected: Arc::clone(&self.collected),
                    finished: Arc::clone(&finished),
                }),
                finished,
            })))
        }
    }

    const CHUNKS: usize = 700;
    let root = crate::testing::temp_dir();
    let (started_tx, started_rx) = mpsc::channel();
    let (release_tx, release_rx) = mpsc::channel();
    let collected = Arc::new(Mutex::new(Vec::new()));
    let context = context(root.path()).with_stream_factory(Arc::new(TinyChunkFactory {
        started: started_tx,
        release: Arc::new(Mutex::new(Some(release_rx))),
        collected: Arc::clone(&collected),
    }));
    let (mut peer, socket) = UnixStream::pair().unwrap();
    peer.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    let input = socket.try_clone().unwrap();
    let serving = thread::spawn(move || serve(input, socket, context));

    // Open envelope stream and wait for RECEIVE_WINDOW.
    peer.write_all(
        &encode_frame(&Frame::Open {
            stream_id: 1,
            service: ENVELOPE_SERVICE.into(),
            metadata: Vec::new(),
            receive_window: 1024 * 1024,
        })
        .unwrap(),
    )
    .unwrap();
    let mut frame_decoder = FrameDecoder::default();
    let mut env_decoder = EnvelopeDecoder::default();
    let mut buf = [0u8; 4096];
    let mut got_open_win = false;
    while !got_open_win {
        let n = peer.read(&mut buf).unwrap();
        for frame in frame_decoder.push(&buf[..n]).unwrap() {
            if matches!(frame, Frame::Window { credit_delta, .. } if credit_delta == RECEIVE_WINDOW)
            {
                got_open_win = true;
            }
        }
    }

    // Send Open + 700 tiny 1-byte chunks + Fin all within a single RECEIVE_WINDOW.
    let mut payload = encode_envelope(&Envelope {
        source: Address {
            host: "endpoint-fixture".into(),
            port: "test".into(),
        },
        dest: address("test"),
        packet: Packet::Stream(StreamPacket::Open {
            id: "tiny-1".into(),
            name: "tiny".into(),
            message: None,
        }),
    })
    .unwrap();
    for seq in 1..=CHUNKS {
        payload.extend(
            encode_envelope(&Envelope {
                source: Address {
                    host: "endpoint-fixture".into(),
                    port: "test".into(),
                },
                dest: address("test"),
                packet: Packet::Stream(StreamPacket::Data {
                    id: "tiny-1".into(),
                    seq: seq as u64,
                    message: None,
                    bytes: Some(vec![(seq & 0xff) as u8]),
                }),
            })
            .unwrap(),
        );
    }
    payload.extend(
        encode_envelope(&Envelope {
            source: Address {
                host: "endpoint-fixture".into(),
                port: "test".into(),
            },
            dest: address("test"),
            packet: Packet::Stream(StreamPacket::Fin {
                id: "tiny-1".into(),
            }),
        })
        .unwrap(),
    );
    assert!(
        payload.len() < RECEIVE_WINDOW as usize,
        "test burst ({}) must fit within one RECEIVE_WINDOW ({})",
        payload.len(),
        RECEIVE_WINDOW
    );
    for chunk in payload.chunks(crate::transport::frame::FRAME_MAX_DATA_SIZE) {
        peer.write_all(
            &encode_frame(&Frame::Data {
                stream_id: 1,
                data: chunk.to_vec(),
            })
            .unwrap(),
        )
        .unwrap();
    }

    // Wait until writer enters write() on the first chunk while all remaining 699 + Fin are queued.
    started_rx.recv_timeout(Duration::from_secs(2)).unwrap();
    release_tx.send(()).unwrap();

    let mut closed = false;
    while !closed {
        let n = peer.read(&mut buf).unwrap();
        assert!(n > 0);
        for frame in frame_decoder.push(&buf[..n]).unwrap() {
            if let Frame::Data { data, .. } = frame {
                for env in env_decoder.push(&data).unwrap() {
                    match env.packet {
                        Packet::Stream(StreamPacket::Close { id, .. }) if id == "tiny-1" => {
                            closed = true;
                        }
                        Packet::Stream(StreamPacket::Cancel { id, error }) if id == "tiny-1" => {
                            panic!("stream cancelled unexpectedly: {error:?}");
                        }
                        _ => {}
                    }
                }
            }
        }
    }

    let expected: Vec<u8> = (1..=CHUNKS).map(|seq| (seq & 0xff) as u8).collect();
    assert_eq!(*collected.lock().unwrap(), expected);

    peer.shutdown(Shutdown::Both).unwrap();
    assert!(serving.join().unwrap().is_ok());
}

use super::*;

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

#[test]
fn matches_typescript_frame_v1_wire_vectors() {
    let vectors = [
        (
            Frame::Open {
                stream_id: 1,
                receive_window: 256,
                service: "network.tcp".to_string(),
                metadata: vec![0xaa, 0xbb],
            },
            "0000001901010000000100000100000b6e6574776f726b2e746370aabb",
        ),
        (
            Frame::Data {
                stream_id: 2,
                data: b"abc".to_vec(),
            },
            "00000009010200000002616263",
        ),
        (
            Frame::Window {
                stream_id: 3,
                credit_delta: 65_536,
            },
            "0000000a01030000000300010000",
        ),
        (Frame::Fin { stream_id: 4 }, "00000006010400000004"),
        (
            Frame::Reset {
                stream_id: 5,
                code: RESET_CANCELLED,
                message: "stop".to_string(),
            },
            "0000000c010500000005000473746f70",
        ),
    ];

    for (frame, expected) in vectors {
        let encoded = encode_frame(&frame).expect("encode frame");
        assert_eq!(hex(&encoded), expected);
        assert_eq!(decode_frame(&encoded).expect("decode frame"), frame);
    }
}

#[test]
fn open_service_and_metadata_have_independent_size_limits() {
    assert!(
        encode_frame(&Frame::Open {
            stream_id: 1,
            receive_window: 8,
            service: "s".repeat(FRAME_MAX_SERVICE_SIZE + 1),
            metadata: Vec::new(),
        })
        .is_err()
    );
    assert!(
        encode_frame(&Frame::Open {
            stream_id: 1,
            receive_window: 8,
            service: "test".to_string(),
            metadata: vec![0; FRAME_MAX_METADATA_SIZE + 1],
        })
        .is_err()
    );

    let mut payload = Vec::with_capacity(OPEN_FIXED_SIZE + 1 + FRAME_MAX_METADATA_SIZE + 1);
    payload.extend_from_slice(&8u32.to_be_bytes());
    payload.extend_from_slice(&1u16.to_be_bytes());
    payload.push(b'x');
    payload.extend(std::iter::repeat_n(0, FRAME_MAX_METADATA_SIZE + 1));
    assert!(decode_open(1, &payload).is_err());
}

#[test]
fn decoder_restores_split_and_coalesced_frames() {
    let first = encode_frame(&Frame::Data {
        stream_id: 1,
        data: b"one".to_vec(),
    })
    .expect("encode first");
    let second = encode_frame(&Frame::Fin { stream_id: 1 }).expect("encode second");
    let mut joined = first.clone();
    joined.extend_from_slice(&second);
    let mut decoder = FrameDecoder::default();
    assert!(
        decoder
            .push(&joined[..3])
            .expect("partial header")
            .is_empty()
    );
    assert!(
        decoder
            .push(&joined[3..first.len() - 1])
            .expect("partial body")
            .is_empty()
    );
    assert_eq!(
        decoder.push(&joined[first.len() - 1..]).expect("finish"),
        vec![
            Frame::Data {
                stream_id: 1,
                data: b"one".to_vec(),
            },
            Frame::Fin { stream_id: 1 },
        ]
    );
    assert!(decoder.is_empty());
}

#[test]
fn decoder_restores_byte_at_a_time_fragmentation() {
    let data = (0..4096)
        .map(|index| (index & 0xff) as u8)
        .collect::<Vec<_>>();
    let frame = Frame::Data {
        stream_id: 9,
        data: data.clone(),
    };
    let encoded = encode_frame(&frame).expect("encode fragmented frame");
    let mut decoder = FrameDecoder::default();
    let mut frames = Vec::new();
    for byte in encoded {
        frames.extend(decoder.push(&[byte]).expect("decode fragment"));
    }
    assert_eq!(frames, vec![frame]);
    assert!(decoder.is_empty());
}

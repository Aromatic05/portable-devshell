use std::fs;
use std::sync::Arc;

use super::{
    ArtifactDirectPushInput, ArtifactDirectReceiveOpenInput, ArtifactDirectTransfer,
    advertised_hosts,
};
use crate::capability::artifact::payload::ArtifactPayloadStore;
use crate::capability::artifact::receive::{ArtifactReceiveBeginInput, ArtifactReceiveStore};
use crate::capability::artifact::store::ArtifactStore;
use crate::capability::artifact::unix_time_millis;
use crate::instance::sandbox::policy::DisabledSecurityPolicy;

#[test]
fn only_advertises_private_or_loopback_ipv4_addresses() {
    for host in advertised_hosts() {
        let ip: std::net::Ipv4Addr = host.parse().unwrap();
        let octets = ip.octets();
        let shared = octets[0] == 100 && (64..=127).contains(&octets[1]);
        assert!(ip.is_loopback() || ip.is_private() || ip.is_link_local() || shared);
    }
}

#[test]
fn pushes_raw_chunks_through_http_into_the_existing_receive_commit_path() {
    let root = crate::testing::temp_dir();
    let source_workspace = root.path().join("source");
    let target_workspace = root.path().join("target");
    fs::create_dir(&source_workspace).unwrap();
    fs::create_dir(&target_workspace).unwrap();
    let bytes = b"direct artifact payload";
    fs::write(source_workspace.join("payload.bin"), bytes).unwrap();

    let artifacts = ArtifactStore::new(root.path().join("artifacts")).unwrap();
    let payloads = ArtifactPayloadStore::new(root.path().join("payloads"), artifacts).unwrap();
    let opened = payloads
        .open_path(
            &source_workspace,
            "./payload.bin",
            &DisabledSecurityPolicy,
            unix_time_millis() + 60_000,
        )
        .unwrap();
    let receives = ArtifactReceiveStore::new(root.path().join("receives")).unwrap();
    let receive = receives
        .begin(
            &crate::tool::ToolCancellation::default(),
            &target_workspace,
            &DisabledSecurityPolicy,
            ArtifactReceiveBeginInput {
                descriptor: opened.descriptor.clone(),
                overwrite: false,
                target_path: "./payload.bin".to_string(),
            },
        )
        .unwrap();
    let direct = ArtifactDirectTransfer::new(Arc::clone(&payloads), Arc::clone(&receives));
    let receiver = direct
        .open_receiver(
            &crate::tool::ToolCancellation::default(),
            ArtifactDirectReceiveOpenInput {
                expires_at_ms: unix_time_millis() + 60_000,
                receive_id: receive.receive_id.clone(),
            },
        )
        .unwrap();

    let mut offset = 0;
    while offset < opened.descriptor.payload_bytes as u64 {
        let pushed = direct
            .push_chunk(ArtifactDirectPushInput {
                max_bytes: 5,
                offset_bytes: offset,
                payload_id: opened.payload_id.clone(),
                urls: receiver.urls.clone(),
            })
            .unwrap();
        offset = pushed.next_offset_bytes;
    }
    direct.close_receiver(&receiver.receiver_id).unwrap();
    let finished = receives.finish(&receive.receive_id).unwrap();

    assert_eq!(finished.bytes, bytes.len());
    assert_eq!(finished.blake3, opened.descriptor.payload_blake3);
    assert_eq!(
        fs::read(target_workspace.join("payload.bin")).unwrap(),
        bytes
    );
}

use super::{WorkerConfig, WorkerReverseConfig};

#[test]
fn reverse_proxy_url_round_trips_and_old_config_defaults_to_none() {
    let config = WorkerConfig {
        version: 1,
        instance: "proxy-test".to_string(),
        created_at: 1,
        reverse: Some(WorkerReverseConfig {
            controller_url: "https://controller.example".to_string(),
            spki_sha256: None,
            device_token: "token".to_string(),
            generation: 7,
            proxy_url: Some("socks5h://127.0.0.1:1080".to_string()),
            pending_migration_receipts: Vec::new(),
        }),
    };
    let encoded = toml::to_string(&config).unwrap();
    assert!(encoded.contains("proxyUrl = \"socks5h://127.0.0.1:1080\""));
    let decoded: WorkerConfig = toml::from_str(&encoded).unwrap();
    assert_eq!(
        decoded.reverse.unwrap().proxy_url.as_deref(),
        Some("socks5h://127.0.0.1:1080")
    );

    let old: WorkerConfig = toml::from_str(
        r#"
version = 1
instance = "old"
createdAt = 1

[reverse]
controllerUrl = "https://controller.example"
deviceToken = "token"
generation = 2
"#,
    )
    .unwrap();
    let old_reverse = old.reverse.unwrap();
    assert_eq!(old_reverse.proxy_url, None);
    assert_eq!(old_reverse.spki_sha256, None);
}

use super::*;

#[test]
fn validates_terminal_dimensions_consistently() {
    assert!(validate_terminal_dimensions(1, 1).is_ok());
    assert!(validate_terminal_dimensions(2, 1).is_ok());
    assert!(validate_terminal_dimensions(120, 36).is_ok());
    assert!(validate_terminal_dimensions(1000, 1000).is_ok());

    assert!(validate_terminal_dimensions(0, 24).is_err());
    assert!(validate_terminal_dimensions(80, 0).is_err());
    assert!(validate_terminal_dimensions(1001, 24).is_err());
    assert!(validate_terminal_dimensions(80, 1001).is_err());
}

#[test]
fn validates_terminal_names_consistently() {
    assert!(validate_terminal_name("a").is_ok());
    assert!(validate_terminal_name("dev_shell-1.0").is_ok());
    assert!(validate_terminal_name(&"a".repeat(64)).is_ok());

    assert!(validate_terminal_name("").is_err());
    assert!(validate_terminal_name("-bad").is_err());
    assert!(validate_terminal_name("_bad").is_err());
    assert!(validate_terminal_name(".bad").is_err());
    assert!(validate_terminal_name("bad name").is_err());
    assert!(validate_terminal_name(&"a".repeat(65)).is_err());
}

#[test]
fn handshake_deserializes_legacy_v2_without_capabilities() {
    let legacy = serde_json::json!({
        "version": PROTOCOL_VERSION,
        "pid": 1234,
        "instance": "alpha",
        "generation": "gen-1",
        "executionIdentity": "exec-1",
    });
    let parsed: Handshake = serde_json::from_value(legacy).expect("legacy handshake");
    assert_eq!(parsed.version, PROTOCOL_VERSION);
    assert!(parsed.capabilities.is_empty());
}

#[test]
fn handshake_roundtrips_capabilities_when_present() {
    let handshake = Handshake {
        version: PROTOCOL_VERSION,
        pid: 42,
        instance: "alpha".to_owned(),
        generation: "gen-2".to_owned(),
        execution_identity: "exec-2".to_owned(),
        capabilities: vec![CAP_TERMINAL_LEASE_OWNER.to_owned()],
    };
    let encoded = serde_json::to_value(&handshake).expect("serialize handshake");
    let decoded: Handshake = serde_json::from_value(encoded).expect("deserialize handshake");
    assert_eq!(
        decoded.capabilities,
        vec![CAP_TERMINAL_LEASE_OWNER.to_owned()]
    );
}

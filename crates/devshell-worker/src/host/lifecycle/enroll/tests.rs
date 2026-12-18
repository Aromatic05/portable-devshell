use super::{enrollment_endpoint, validate_controller_url, validate_proxy_url};

#[test]
fn replacement_requires_explicit_consent_only_for_a_running_worker() {
    assert!(super::require_runtime_replacement(false, false, "fixture").is_ok());
    assert!(super::require_runtime_replacement(true, true, "fixture").is_ok());
    let error = super::require_runtime_replacement(true, false, "fixture").unwrap_err();
    assert!(error.contains("terminates its managed processes"));
    assert!(error.contains("--replace-running"));
    assert!(error.contains("new Device Code"));
}

#[test]
fn enrollment_endpoint_preserves_base_path() {
    assert_eq!(
        enrollment_endpoint("https://example.test/base")
            .unwrap()
            .as_str(),
        "https://example.test/base/reverse/v1/enroll"
    );
}

#[test]
fn rejects_public_plain_http() {
    assert!(validate_controller_url("http://example.test").is_err());
    assert!(validate_controller_url("http://127.0.0.1:17890").is_ok());
}

#[test]
fn reverse_proxy_url_accepts_only_supported_anonymous_proxy_schemes() {
    assert!(validate_proxy_url("http://127.0.0.1:8080").is_ok());
    assert!(validate_proxy_url("socks5://127.0.0.1:1080").is_ok());
    assert!(validate_proxy_url("socks5h://proxy.example:1080").is_ok());
    assert!(validate_proxy_url("https://proxy.example:8443").is_err());
    assert!(validate_proxy_url("socks5://user:secret@127.0.0.1:1080").is_err());
    assert!(validate_proxy_url("http://proxy.example").is_ok());
}

use super::target_key;

#[test]
fn current_target_is_supported_in_ci() {
    assert!(target_key().is_ok());
}

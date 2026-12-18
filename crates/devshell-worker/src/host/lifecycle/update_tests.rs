use super::*;

#[test]
fn truthy_env_flag_parsing_handles_standard_values() {
    for truthy in ["1", "true", "TRUE", "yes", "On", " 1 "] {
        assert!(is_truthy_flag(truthy), "expected truthy: {truthy}");
    }
    for falsy in ["", "0", "false", "no", "off", "random"] {
        assert!(!is_truthy_flag(falsy), "expected falsy: {falsy}");
    }
}

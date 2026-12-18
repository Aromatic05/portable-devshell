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

use super::*;

#[test]
fn parses_linux_distribution() {
    let distribution = parse_os_release(
        "ID=ubuntu\nNAME=Ubuntu\nPRETTY_NAME=\"Ubuntu 24.04 LTS\"\nVERSION_ID=\"24.04\"\n",
    )
    .unwrap();
    assert_eq!(distribution.id, "ubuntu");
    assert_eq!(distribution.name, "Ubuntu 24.04 LTS");
    assert_eq!(distribution.version.as_deref(), Some("24.04"));
}

#[test]
fn reports_arch_as_rolling_when_version_is_absent() {
    let distribution = parse_os_release("ID=arch\nPRETTY_NAME=\"Arch Linux\"\n").unwrap();
    assert_eq!(distribution.version.as_deref(), Some("rolling"));
}

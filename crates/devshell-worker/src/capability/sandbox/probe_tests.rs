use super::probe_sandbox;

#[test]
fn probe_sandbox_returns_consistent_os_and_driver_report() {
    let report = probe_sandbox();
    assert_eq!(report.os, std::env::consts::OS);
    assert_eq!(report.arch, std::env::consts::ARCH);
    #[cfg(target_os = "linux")]
    {
        assert!(!report.seatbelt.supported);
        if report.landlock.supported {
            assert_eq!(report.recommended_driver.as_deref(), Some("landlock"));
            assert!(report.landlock.abi_version.unwrap_or(0) >= 1);
        }
    }
    #[cfg(target_os = "macos")]
    {
        assert!(!report.landlock.supported);
        if report.seatbelt.supported {
            assert_eq!(report.recommended_driver.as_deref(), Some("seatbelt"));
        }
    }
}

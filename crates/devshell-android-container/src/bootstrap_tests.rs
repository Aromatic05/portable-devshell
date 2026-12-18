use super::{ensure_group_entry, patch_pacman_conf_text};

#[test]
fn adds_and_updates_android_network_group_without_duplicates() {
    let input = "root:x:0:root\nalpm:x:980:\n";
    let members = vec!["root".to_string(), "alpm".to_string(), "dev".to_string()];
    let first = ensure_group_entry(input, "aid_inet", 3003, &members);
    assert!(first.contains("aid_inet:x:3003:root,alpm,dev\n"));

    let second = ensure_group_entry(&first, "aid_inet", 3003, &members);
    assert_eq!(first, second);
}

#[test]
fn injects_disable_sandbox_into_pacman_options_once() {
    let input = "# comment\n[options]\nHoldPkg = pacman glibc\nArchitecture = auto\n";
    let patched = patch_pacman_conf_text(input);
    assert!(patched.contains("[options]\nDisableSandbox\nHoldPkg = pacman glibc"));
    assert_eq!(patch_pacman_conf_text(&patched), patched);
}

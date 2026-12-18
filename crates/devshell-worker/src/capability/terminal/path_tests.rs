use crate::instance::sandbox::{SecurityMode, build_security_policy};

use super::resolve_cwd;

#[test]
fn terminal_workspace_cwd_accepts_dot_backslash_syntax() {
    let workspace = crate::testing::temp_dir();
    let nested = workspace.path().join("nested");
    std::fs::create_dir_all(&nested).unwrap();
    let policy = build_security_policy(SecurityMode::Disabled);

    let resolved = resolve_cwd(workspace.path(), policy.as_ref(), Some(".\\nested")).unwrap();

    assert_eq!(resolved.canonical, nested.canonicalize().unwrap());
}

use super::ShellCommand;
use std::collections::BTreeMap;
use std::path::PathBuf;

#[test]
fn tty_upgrades_missing_empty_or_dumb_term_to_xterm_256color() {
    for initial in [
        BTreeMap::new(),
        BTreeMap::from([("TERM".to_string(), None)]),
        BTreeMap::from([("TERM".to_string(), Some("".to_string()))]),
        BTreeMap::from([("TERM".to_string(), Some("dumb".to_string()))]),
        BTreeMap::from([("TERM".to_string(), Some("DUMB".to_string()))]),
    ] {
        let prepared = ShellCommand::prepare_program(
            PathBuf::from("/bin/sh"),
            Vec::new(),
            None,
            None,
            None,
            &initial,
            None,
            true,
        )
        .expect("prepare tty program");
        assert_eq!(
            prepared.env.get("TERM"),
            Some(&Some("xterm-256color".to_string()))
        );
        assert_eq!(
            prepared.env.get("COLORTERM"),
            Some(&Some("truecolor".to_string()))
        );
    }
}

#[test]
fn tty_preserves_explicit_non_dumb_term_and_pipe_leaves_dumb_untouched() {
    let custom = BTreeMap::from([("TERM".to_string(), Some("vt100".to_string()))]);
    let prepared_tty = ShellCommand::prepare_program(
        PathBuf::from("/bin/sh"),
        Vec::new(),
        None,
        None,
        None,
        &custom,
        None,
        true,
    )
    .expect("prepare tty program");
    assert_eq!(
        prepared_tty.env.get("TERM"),
        Some(&Some("vt100".to_string()))
    );

    let dumb = BTreeMap::from([("TERM".to_string(), Some("dumb".to_string()))]);
    let prepared_pipe = ShellCommand::prepare_program(
        PathBuf::from("/bin/sh"),
        Vec::new(),
        None,
        None,
        None,
        &dumb,
        None,
        false,
    )
    .expect("prepare pipe program");
    assert_eq!(
        prepared_pipe.env.get("TERM"),
        Some(&Some("dumb".to_string()))
    );
}

#[cfg(unix)]
#[test]
fn std_command_strips_control_builtin_extension_sources_env() {
    let prepared = ShellCommand::prepare_program(
        PathBuf::from("/bin/sh"),
        Vec::new(),
        None,
        None,
        None,
        &BTreeMap::from([(
            "PORTABLE_DEVSHELL_BUILTIN_EXTENSION_SOURCES".to_string(),
            Some("[]".to_string()),
        )]),
        None,
        false,
    )
    .expect("prepare shell program");
    let command = prepared.std_command();
    let removed = command
        .get_envs()
        .find(|(key, _)| *key == "PORTABLE_DEVSHELL_BUILTIN_EXTENSION_SOURCES");
    assert_eq!(
        removed,
        Some((
            std::ffi::OsStr::new("PORTABLE_DEVSHELL_BUILTIN_EXTENSION_SOURCES"),
            None
        ))
    );
}

#[cfg(unix)]
#[test]
fn posix_sh_uses_dash_c_while_bash_uses_noprofile_norc() {
    use super::ShellRuntime;
    use std::ffi::OsString;

    let bash = ShellRuntime {
        executable: PathBuf::from("/bin/bash"),
        kind: "bash".to_string(),
        version: "5.2".to_string(),
    };
    let prepared_bash = ShellCommand::prepare(
        &bash,
        "echo hi",
        None,
        None,
        None,
        &BTreeMap::new(),
        None,
        false,
    )
    .expect("prepare bash");
    assert_eq!(
        prepared_bash.args,
        vec![
            OsString::from("--noprofile"),
            OsString::from("--norc"),
            OsString::from("-c"),
            OsString::from("echo hi"),
        ]
    );

    let sh = ShellRuntime {
        executable: PathBuf::from("/system/bin/sh"),
        kind: "sh".to_string(),
        version: "unknown".to_string(),
    };
    let prepared_sh = ShellCommand::prepare(
        &sh,
        "echo hi",
        None,
        None,
        None,
        &BTreeMap::new(),
        None,
        false,
    )
    .expect("prepare sh");
    assert_eq!(
        prepared_sh.args,
        vec![OsString::from("-c"), OsString::from("echo hi")]
    );
}

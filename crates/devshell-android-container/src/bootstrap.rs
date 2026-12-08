use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::Path;

#[cfg(unix)]
fn set_unix_mode(path: &Path, mode: u32) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(path, fs::Permissions::from_mode(mode))
}

#[cfg(not(unix))]
fn set_unix_mode(_path: &Path, _mode: u32) -> std::io::Result<()> {
    Ok(())
}

pub const AID_INET_GID: u32 = 3003;
pub const AID_NET_RAW_GID: u32 = 3004;

pub fn prepare_arch_rootfs(
    rootfs: &Path,
    mirror_url: Option<&str>,
    username: Option<&str>,
    arch_hint: Option<&str>,
) -> Result<(), String> {
    if !rootfs.is_dir() {
        return Err(format!("rootfs directory does not exist: {}", rootfs.display()));
    }

    for rel in [
        "proc",
        "sys",
        "dev",
        "dev/pts",
        "dev/shm",
        "tmp",
        "run",
        "etc",
        "etc/pacman.d",
        "usr/local/bin",
        "root",
        "storage/emulated/0",
    ] {
        let dir = rootfs.join(rel);
        fs::create_dir_all(&dir)
            .map_err(|err| format!("failed to create {}: {err}", dir.display()))?;
    }
    let _ = set_unix_mode(&rootfs.join("tmp"), 0o1777);

    // Replace broken systemd-resolved resolv.conf symlinks with a regular file.
    ensure_regular_resolv_conf(rootfs)?;
    ensure_hosts_file(rootfs)?;
    patch_android_network_groups(rootfs, username)?;
    patch_pacman_conf(rootfs)?;
    if let Some(mirror) = mirror_url.filter(|value| !value.trim().is_empty()) {
        write_mirrorlist(rootfs, mirror.trim())?;
    }
    write_init_script(rootfs, arch_hint)?;
    Ok(())
}

pub fn sync_dns(rootfs: &Path, servers: &[String]) -> Result<(), String> {
    let etc_dir = rootfs.join("etc");
    fs::create_dir_all(&etc_dir)
        .map_err(|err| format!("failed to create {}: {err}", etc_dir.display()))?;
    let target = etc_dir.join("resolv.conf");
    if fs::symlink_metadata(&target).is_ok_and(|meta| meta.file_type().is_symlink()) {
        let _ = fs::remove_file(&target);
    }

    let cleaned: Vec<&str> = servers
        .iter()
        .map(|s| s.trim())
        .filter(|s| !s.is_empty() && !s.contains('\n') && !s.contains('\r'))
        .collect();

    let mut content = String::from("# Managed by Portable DevShell Android\n");
    if cleaned.is_empty() {
        content.push_str("nameserver 1.1.1.1\nnameserver 8.8.8.8\n");
    } else {
        for server in cleaned {
            content.push_str("nameserver ");
            content.push_str(server);
            content.push('\n');
        }
    }

    let temp = etc_dir.join(format!(".resolv.conf.tmp.{}", std::process::id()));
    {
        let mut file = OpenOptions::new()
            .create(true)
            .truncate(true)
            .write(true)
            .open(&temp)
            .map_err(|err| format!("failed to write {}: {err}", temp.display()))?;
        file.write_all(content.as_bytes())
            .map_err(|err| format!("failed to write {}: {err}", temp.display()))?;
        let _ = file.sync_all();
    }
    let _ = set_unix_mode(&temp, 0o644);
    fs::rename(&temp, &target)
        .map_err(|err| format!("failed to replace {}: {err}", target.display()))?;
    Ok(())
}

fn ensure_regular_resolv_conf(rootfs: &Path) -> Result<(), String> {
    let resolv = rootfs.join("etc/resolv.conf");
    let needs_seed = match fs::symlink_metadata(&resolv) {
        Ok(meta) if meta.file_type().is_symlink() => {
            let _ = fs::remove_file(&resolv);
            true
        }
        Ok(_) => fs::read_to_string(&resolv)
            .map(|body| !body.lines().any(|line| line.trim_start().starts_with("nameserver")))
            .unwrap_or(true),
        Err(_) => true,
    };
    if needs_seed {
        sync_dns(rootfs, &[])?;
    }
    Ok(())
}

fn ensure_hosts_file(rootfs: &Path) -> Result<(), String> {
    let hosts = rootfs.join("etc/hosts");
    let existing = fs::read_to_string(&hosts).unwrap_or_default();
    if existing.contains("127.0.0.1") && existing.contains("localhost") {
        return Ok(());
    }
    let mut updated = existing;
    if !updated.is_empty() && !updated.ends_with('\n') {
        updated.push('\n');
    }
    updated.push_str("127.0.0.1 localhost devshell-arch\n::1 localhost ip6-localhost\n");
    fs::write(&hosts, updated)
        .map_err(|err| format!("failed to write {}: {err}", hosts.display()))
}

fn patch_android_network_groups(rootfs: &Path, username: Option<&str>) -> Result<(), String> {
    let group_path = rootfs.join("etc/group");
    if !group_path.is_file() {
        return Ok(());
    }
    let content = fs::read_to_string(&group_path)
        .map_err(|err| format!("failed to read {}: {err}", group_path.display()))?;

    let mut members = vec!["root".to_string(), "alpm".to_string()];
    if let Some(user) = username.map(str::trim).filter(|u| !u.is_empty() && *u != "root") {
        members.push(user.to_string());
    }

    let updated = ensure_group_entry(&content, "aid_inet", AID_INET_GID, &members);
    let updated = ensure_group_entry(&updated, "aid_net_raw", AID_NET_RAW_GID, &members);
    if updated != content {
        fs::write(&group_path, updated)
            .map_err(|err| format!("failed to write {}: {err}", group_path.display()))?;
    }
    Ok(())
}

pub(crate) fn ensure_group_entry(
    group_file: &str,
    name: &str,
    gid: u32,
    required_members: &[String],
) -> String {
    let gid_str = gid.to_string();
    let mut lines: Vec<String> = Vec::new();
    let mut found = false;

    for raw in group_file.lines() {
        let parts: Vec<&str> = raw.split(':').collect();
        if parts.len() >= 4 && (parts[0] == name || parts[2] == gid_str) {
            found = true;
            let mut existing: Vec<String> = parts[3]
                .split(',')
                .map(str::trim)
                .filter(|m| !m.is_empty())
                .map(ToOwned::to_owned)
                .collect();
            for member in required_members {
                if !existing.iter().any(|item| item == member) {
                    existing.push(member.clone());
                }
            }
            lines.push(format!(
                "{}:{}:{}:{}",
                parts[0],
                parts[1],
                parts[2],
                existing.join(",")
            ));
        } else {
            lines.push(raw.to_string());
        }
    }

    if !found {
        lines.push(format!("{name}:x:{gid}:{}", required_members.join(",")));
    }

    let mut out = lines.join("\n");
    out.push('\n');
    out
}

pub(crate) fn patch_pacman_conf_text(content: &str) -> String {
    let mut has_disable_sandbox = false;
    let mut lines: Vec<String> = Vec::new();
    for line in content.lines() {
        let trimmed = line.trim();
        if trimmed == "DisableSandbox" {
            has_disable_sandbox = true;
        }
        lines.push(line.to_string());
    }
    if has_disable_sandbox {
        let mut out = lines.join("\n");
        if content.ends_with('\n') {
            out.push('\n');
        }
        return out;
    }

    let mut result: Vec<String> = Vec::new();
    let mut inserted = false;
    for line in lines {
        let is_options = line.trim() == "[options]";
        result.push(line);
        if is_options && !inserted {
            result.push("DisableSandbox".to_string());
            inserted = true;
        }
    }
    if !inserted {
        result.push("[options]".to_string());
        result.push("DisableSandbox".to_string());
    }
    let mut out = result.join("\n");
    out.push('\n');
    out
}

fn patch_pacman_conf(rootfs: &Path) -> Result<(), String> {
    let conf_path = rootfs.join("etc/pacman.conf");
    if !conf_path.is_file() {
        return Ok(());
    }
    let content = fs::read_to_string(&conf_path)
        .map_err(|err| format!("failed to read {}: {err}", conf_path.display()))?;
    let patched = patch_pacman_conf_text(&content);
    if patched != content {
        fs::write(&conf_path, patched)
            .map_err(|err| format!("failed to write {}: {err}", conf_path.display()))?;
    }
    Ok(())
}

fn write_mirrorlist(rootfs: &Path, mirror_url: &str) -> Result<(), String> {
    let path = rootfs.join("etc/pacman.d/mirrorlist");
    let content = format!("# Configured by Portable DevShell Android\nServer = {mirror_url}\n");
    fs::write(&path, content).map_err(|err| format!("failed to write {}: {err}", path.display()))
}

fn write_init_script(rootfs: &Path, arch_hint: Option<&str>) -> Result<(), String> {
    let populate_keyring = match arch_hint {
        Some("x86_64" | "x64") => "archlinux",
        _ => "archlinuxarm",
    };
    let script = format!(
        r#"#!/bin/bash
set -euo pipefail

echo "[devshell-arch] Initializing pacman keyring ({populate_keyring})..."
pacman-key --init
pacman-key --populate {populate_keyring} || pacman-key --populate archlinux || true

echo "[devshell-arch] Syncing package databases..."
pacman -Sy --noconfirm

if [ "$#" -gt 0 ]; then
    echo "[devshell-arch] Installing requested packages: $*"
    pacman -S --noconfirm --needed "$@"
fi

echo "[devshell-arch] Bootstrap complete."
"#
    );
    let script_path = rootfs.join("usr/local/bin/devshell-arch-init");
    fs::write(&script_path, script)
        .map_err(|err| format!("failed to write {}: {err}", script_path.display()))?;
    set_unix_mode(&script_path, 0o755)
        .map_err(|err| format!("failed to chmod {}: {err}", script_path.display()))?;
    Ok(())
}

#[cfg(test)]
mod tests {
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
}

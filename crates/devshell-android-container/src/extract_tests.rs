use super::*;
use std::io::Cursor;
use tar::{Builder, EntryType, Header};

fn temp_test_dir(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "devshell-extract-test-{tag}-{}",
        std::process::id()
    ));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    dir
}

#[test]
fn rejects_parent_traversal_and_absolute_paths() {
    assert!(sanitize_tar_rel_path(Path::new("../escape")).is_err());
    assert!(sanitize_tar_rel_path(Path::new("a/../../escape")).is_err());
    assert!(sanitize_tar_rel_path(Path::new("/etc/passwd")).is_err());
    assert_eq!(
        sanitize_tar_rel_path(Path::new("./etc/hosts")).unwrap(),
        PathBuf::from("etc/hosts")
    );
}

#[test]
fn unpack_tar_rejects_traversal_dir_entry() {
    let mut bytes = Vec::new();
    {
        let mut builder = Builder::new(&mut bytes);
        let mut header = Header::new_gnu();
        header.set_entry_type(EntryType::Directory);
        header.set_size(0);
        header.set_mode(0o755);
        // Write raw "../outside-dir" into the header name bytes directly.
        let raw_name = b"../outside-dir";
        header.as_gnu_mut().unwrap().name[..raw_name.len()].copy_from_slice(raw_name);
        header.set_cksum();
        builder.append(&header, Cursor::new(&[][..])).unwrap();
        builder.finish().unwrap();
    }

    let staging = temp_test_dir("traversal");
    let err = unpack_tar(Cursor::new(bytes), &staging).unwrap_err();
    assert!(err.contains("refusing unsafe tar entry path"), "got: {err}");
    let _ = fs::remove_dir_all(&staging);
}

#[test]
fn unpack_tar_extracts_normal_nested_entries() {
    let mut bytes = Vec::new();
    {
        let mut builder = Builder::new(&mut bytes);
        let mut dir_hdr = Header::new_gnu();
        dir_hdr.set_entry_type(EntryType::Directory);
        dir_hdr.set_size(0);
        dir_hdr.set_mode(0o555);
        builder
            .append_data(&mut dir_hdr, "etc/cadir", Cursor::new(&[][..]))
            .unwrap();

        let payload = b"hello-rootfs";
        let mut file_hdr = Header::new_gnu();
        file_hdr.set_entry_type(EntryType::Regular);
        file_hdr.set_size(payload.len() as u64);
        file_hdr.set_mode(0o644);
        builder
            .append_data(
                &mut file_hdr,
                "etc/cadir/cert.pem",
                Cursor::new(&payload[..]),
            )
            .unwrap();
        builder.finish().unwrap();
    }

    let staging = temp_test_dir("normal");
    unpack_tar(Cursor::new(bytes), &staging).unwrap();
    assert_eq!(
        fs::read_to_string(staging.join("etc/cadir/cert.pem")).unwrap(),
        "hello-rootfs"
    );
    let _ = fs::remove_dir_all(&staging);
}

#[test]
fn extract_rootfs_preserves_existing_dest_on_invalid_archive() {
    let root = temp_test_dir("tx-preserve");
    let dest = root.join("arch-rootfs");
    fs::create_dir_all(dest.join("etc")).unwrap();
    fs::write(dest.join("etc/marker"), "old-rootfs").unwrap();

    let bad_archive = root.join("corrupt.tar");
    let mut bytes = Vec::new();
    {
        let mut builder = Builder::new(&mut bytes);
        let mut header = Header::new_gnu();
        header.set_entry_type(EntryType::Directory);
        header.set_size(0);
        header.set_mode(0o755);
        let raw_name = b"../escape";
        header.as_gnu_mut().unwrap().name[..raw_name.len()].copy_from_slice(raw_name);
        header.set_cksum();
        builder.append(&header, Cursor::new(&[][..])).unwrap();
        builder.finish().unwrap();
    }
    fs::write(&bad_archive, &bytes).unwrap();

    assert!(extract_rootfs(&bad_archive, &dest, None, None).is_err());
    assert_eq!(
        fs::read_to_string(dest.join("etc/marker")).unwrap(),
        "old-rootfs"
    );
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn valid_archive_keeps_old_rootfs_until_arch_bootstrap_succeeds() {
    let root = temp_test_dir("tx-bootstrap");
    let dest = root.join("arch-rootfs");
    fs::create_dir(&dest).unwrap();
    fs::write(dest.join("marker"), "old-rootfs").unwrap();
    let archive = root.join("rootfs.tar");
    let payload = b"fixture";
    let write_archive = |paths: &[&str]| {
        let mut builder = Builder::new(File::create(&archive).unwrap());
        for path in paths {
            let mut header = Header::new_gnu();
            header.set_entry_type(EntryType::Regular);
            header.set_size(payload.len() as u64);
            header.set_mode(0o755);
            builder
                .append_data(&mut header, path, &payload[..])
                .unwrap();
        }
        builder.finish().unwrap();
    };

    write_archive(&["README"]);
    let error = extract_rootfs(&archive, &dest, None, Some("x64")).unwrap_err();
    assert!(error.contains("not an Arch rootfs"), "{error}");
    assert_eq!(
        fs::read_to_string(dest.join("marker")).unwrap(),
        "old-rootfs"
    );

    write_archive(&["usr/bin/bash", "usr/bin/pacman", "etc"]);
    extract_rootfs(&archive, &dest, None, Some("x64")).unwrap_err();
    assert_eq!(
        fs::read_to_string(dest.join("marker")).unwrap(),
        "old-rootfs"
    );

    write_archive(&["root.x86_64/usr/bin/bash", "root.x86_64/usr/bin/pacman"]);
    extract_rootfs(&archive, &dest, None, Some("x64")).unwrap();
    assert!(dest.join("etc/resolv.conf").is_file());
    assert!(!dest.join("marker").exists());
    fs::remove_dir_all(&root).unwrap();
}

#[cfg(unix)]
#[test]
fn rootless_hardlink_rejects_intermediate_symlink_escape_for_destination_and_source() {
    let root = temp_test_dir("hardlink-symlink-escape");
    let outside = root.join("outside");
    let staging_dst = root.join("staging-dst");
    let staging_src = root.join("staging-src");
    fs::create_dir_all(&outside).unwrap();
    fs::create_dir_all(&staging_dst).unwrap();
    fs::create_dir_all(&staging_src).unwrap();
    let victim = outside.join("victim.txt");
    fs::write(&victim, "original-outside-secret").unwrap();

    // Case 1: Symlink escapes staging, then hardlink tries to overwrite/delete outside victim.
    let mut dst_escape_tar = Vec::new();
    {
        let mut builder = Builder::new(&mut dst_escape_tar);
        let payload = b"attacker-data";
        let mut file_hdr = Header::new_gnu();
        file_hdr.set_entry_type(EntryType::Regular);
        file_hdr.set_size(payload.len() as u64);
        file_hdr.set_mode(0o644);
        builder
            .append_data(&mut file_hdr, "seed.txt", Cursor::new(&payload[..]))
            .unwrap();

        let mut sym_hdr = Header::new_gnu();
        sym_hdr.set_entry_type(EntryType::Symlink);
        sym_hdr.set_size(0);
        sym_hdr.set_mode(0o777);
        builder.append_link(&mut sym_hdr, "esc", &outside).unwrap();

        let mut link_hdr = Header::new_gnu();
        link_hdr.set_entry_type(EntryType::Link);
        link_hdr.set_size(0);
        builder
            .append_link(&mut link_hdr, "esc/victim.txt", "seed.txt")
            .unwrap();
        builder.finish().unwrap();
    }

    let err = unpack_tar(Cursor::new(dst_escape_tar), &staging_dst).unwrap_err();
    assert!(
        err.contains("refusing unsafe hardlink destination"),
        "expected destination symlink rejection, got: {err}"
    );
    assert_eq!(
        fs::read_to_string(&victim).unwrap(),
        "original-outside-secret",
        "outside file must not be overwritten or deleted"
    );

    // Case 2: Symlink escapes staging, then hardlink tries to copy outside secret into staging.
    let mut src_escape_tar = Vec::new();
    {
        let mut builder = Builder::new(&mut src_escape_tar);
        let mut sym_hdr = Header::new_gnu();
        sym_hdr.set_entry_type(EntryType::Symlink);
        sym_hdr.set_size(0);
        sym_hdr.set_mode(0o777);
        builder.append_link(&mut sym_hdr, "esc", &outside).unwrap();

        let mut link_hdr = Header::new_gnu();
        link_hdr.set_entry_type(EntryType::Link);
        link_hdr.set_size(0);
        builder
            .append_link(&mut link_hdr, "stolen.txt", "esc/victim.txt")
            .unwrap();
        builder.finish().unwrap();
    }

    let err = unpack_tar(Cursor::new(src_escape_tar), &staging_src).unwrap_err();
    assert!(
        err.contains("refusing unsafe hardlink source"),
        "expected source symlink rejection, got: {err}"
    );
    assert!(!staging_src.join("stolen.txt").exists());

    // Case 3: Legitimate hardlinks inside staging still materialize cleanly.
    let staging_ok = root.join("staging-ok");
    fs::create_dir_all(&staging_ok).unwrap();
    let mut valid_tar = Vec::new();
    {
        let mut builder = Builder::new(&mut valid_tar);
        let payload = b"legit-payload";
        let mut file_hdr = Header::new_gnu();
        file_hdr.set_entry_type(EntryType::Regular);
        file_hdr.set_size(payload.len() as u64);
        file_hdr.set_mode(0o755);
        builder
            .append_data(&mut file_hdr, "usr/bin/a", Cursor::new(&payload[..]))
            .unwrap();

        let mut link_hdr = Header::new_gnu();
        link_hdr.set_entry_type(EntryType::Link);
        link_hdr.set_size(0);
        builder
            .append_link(&mut link_hdr, "usr/bin/b", "usr/bin/a")
            .unwrap();
        builder.finish().unwrap();
    }
    unpack_tar(Cursor::new(valid_tar), &staging_ok).unwrap();
    assert_eq!(
        fs::read_to_string(staging_ok.join("usr/bin/b")).unwrap(),
        "legit-payload"
    );

    let _ = fs::remove_dir_all(&root);
}

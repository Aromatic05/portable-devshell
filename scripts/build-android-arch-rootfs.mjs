#!/usr/bin/env node
/**
 * Build or fetch a minimal Arch Linux rootfs tarball (aarch64 or x86_64)
 * pre-configured for Portable DevShell's rootful Android container.
 *
 * Modes:
 *   --arch arm64|x64             Target architecture (default: arm64)
 *   --source official|pacstrap   Download official bootstrap tarball OR build minimal via pacstrap
 *   --output <path>              Output .tar.gz path
 *   --mirror <url>               Optional Arch pacman mirror URL
 */
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";

const DEFAULT_URLS = {
    arm64: "http://os.archlinuxarm.org/os/ArchLinuxARM-aarch64-latest.tar.gz",
    x64: "https://geo.mirror.pkgbuild.com/iso/latest/archlinux-bootstrap-x86_64.tar.zst",
};

const DEFAULT_MIRRORS = {
    arm64: "http://mirror.archlinuxarm.org/$arch/$repo",
    x64: "https://geo.mirror.pkgbuild.com/$repo/os/$arch",
};

const MINIMAL_PACSTRAP_PACKAGES = [
    "filesystem",
    "glibc",
    "bash",
    "coreutils",
    "pacman",
    "archlinux-keyring",
    "ca-certificates",
    "curl",
    "gzip",
    "tar",
    "zstd",
    "shadow",
    "util-linux",
    "iproute2",
    "procps-ng",
];

function readArg(args, flag, fallback) {
    const idx = args.indexOf(flag);
    if (idx === -1) return fallback;
    const val = args[idx + 1];
    if (!val || val.startsWith("--")) {
        throw new Error(`${flag} requires a value`);
    }
    return val;
}

function run(command, args, options = {}) {
    const res = spawnSync(command, args, { stdio: "inherit", ...options });
    if (res.status !== 0) {
        throw new Error(`${command} ${args.join(" ")} exited with ${res.status}`);
    }
}

function patchRootfs(rootfsDir, arch, mirror) {
    for (const rel of [
        "proc",
        "sys",
        "dev",
        "dev/pts",
        "dev/shm",
        "tmp",
        "run",
        "etc/pacman.d",
        "usr/local/bin",
        "storage/emulated/0",
    ]) {
        mkdirSync(resolve(rootfsDir, rel), { recursive: true });
    }
    chmodSync(resolve(rootfsDir, "tmp"), 0o1777);

    // Ensure aid_inet (3003) and aid_net_raw (3004) exist and include root, alpm.
    const groupPath = resolve(rootfsDir, "etc/group");
    if (existsSync(groupPath)) {
        let groupContent = readFileSync(groupPath, "utf8");
        for (const [name, gid] of [
            ["aid_inet", "3003"],
            ["aid_net_raw", "3004"],
        ]) {
            if (!groupContent.includes(`${name}:`)) {
                if (!groupContent.endsWith("\n")) groupContent += "\n";
                groupContent += `${name}:x:${gid}:root,alpm\n`;
            }
        }
        writeFileSync(groupPath, groupContent, "utf8");
    }

    // Add DisableSandbox under [options] in pacman.conf for Android kernels without Landlock.
    const pacmanConf = resolve(rootfsDir, "etc/pacman.conf");
    if (existsSync(pacmanConf)) {
        let conf = readFileSync(pacmanConf, "utf8");
        if (!/^\s*DisableSandbox\s*$/mu.test(conf)) {
            conf = conf.replace(/^\[options\]\s*$/mu, "[options]\nDisableSandbox");
            writeFileSync(pacmanConf, conf, "utf8");
        }
    }

    writeFileSync(
        resolve(rootfsDir, "etc/pacman.d/mirrorlist"),
        `# Configured by Portable DevShell Android\nServer = ${mirror}\n`,
        "utf8",
    );
    writeFileSync(
        resolve(rootfsDir, "etc/resolv.conf"),
        "# Managed by Portable DevShell Android\nnameserver 1.1.1.1\nnameserver 8.8.8.8\n",
        "utf8",
    );
    writeFileSync(
        resolve(rootfsDir, "etc/hosts"),
        "127.0.0.1 localhost devshell-arch\n::1 localhost ip6-localhost\n",
        "utf8",
    );
}

const args = process.argv.slice(2);
const arch = readArg(args, "--arch", "arm64");
if (arch !== "arm64" && arch !== "x64") {
    throw new Error(`Unsupported --arch: ${arch} (expected arm64 or x64)`);
}
const source = readArg(args, "--source", "official");
const mirror = readArg(args, "--mirror", DEFAULT_MIRRORS[arch]);
const output = resolve(
    readArg(args, "--output", `portable-devshell-arch-${arch}.tar.gz`),
);

const workDir = mkdtempSync(resolve(tmpdir(), "devshell-arch-rootfs-"));
try {
    const rootfsDir = resolve(workDir, "rootfs");
    mkdirSync(rootfsDir, { recursive: true });

    if (source === "pacstrap") {
        if (arch !== "x64" && process.arch !== "arm64") {
            throw new Error(
                "pacstrap mode requires matching host arch (or binfmt/qemu); use --source official for cross-arch tarballs.",
            );
        }
        run("pacstrap", ["-c", "-G", "-M", rootfsDir, ...MINIMAL_PACSTRAP_PACKAGES]);
    } else if (source === "official") {
        const url = readArg(args, "--url", DEFAULT_URLS[arch]);
        const archivePath = resolve(workDir, url.endsWith(".zst") ? "base.tar.zst" : "base.tar.gz");
        console.log(`Downloading ${url}...`);
        run("curl", ["-fL", "--retry", "3", url, "-o", archivePath]);
        const extractDir = resolve(workDir, "extracted");
        mkdirSync(extractDir, { recursive: true });
        const tarFlags = [
            "--delay-directory-restore",
            "--no-same-owner",
            ...(process.getuid && process.getuid() !== 0 ? ["--no-same-permissions"] : []),
        ];
        if (archivePath.endsWith(".zst")) {
            run("tar", ["--zstd", ...tarFlags, "-xf", archivePath, "-C", extractDir]);
        } else {
            run("tar", [...tarFlags, "-xzf", archivePath, "-C", extractDir]);
        }
        // Arch x86_64 bootstrap tarballs extract under root.x86_64/
        const nestedX64 = resolve(extractDir, "root.x86_64");
        const sourceRoot = existsSync(nestedX64) ? nestedX64 : extractDir;
        if (process.getuid && process.getuid() !== 0) {
            run("chmod", ["-R", "u+rwX", extractDir]);
        }
        rmSync(rootfsDir, { recursive: true, force: true });
        run("mv", [sourceRoot, rootfsDir]);
    } else {
        throw new Error(`Unsupported --source: ${source} (expected official or pacstrap)`);
    }

    patchRootfs(rootfsDir, arch, mirror);
    mkdirSync(dirname(output), { recursive: true });
    run("tar", ["-C", rootfsDir, "-czf", output, "."]);
    const sha = createHash("sha256").update(readFileSync(output)).digest("hex");
    writeFileSync(`${output}.sha256`, `${sha}  ${output.split("/").pop()}\n`, "utf8");
    console.log(`Built Arch rootfs: ${output} (sha256: ${sha})`);
} finally {
    spawnSync("chmod", ["-R", "u+rwX", workDir], { stdio: "ignore" });
    rmSync(workDir, { recursive: true, force: true });
}

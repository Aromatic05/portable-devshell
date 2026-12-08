package com.portabledevshell.android.container

import android.os.Build

data class ArchRootfsPreset(
    val id: String,
    val title: String,
    val description: String,
    val url: String,
    val arch: String,
    val mirror: String,
)

object ArchRootfsSources {
    fun deviceArch(): String {
        val abi = Build.SUPPORTED_ABIS.firstOrNull().orEmpty()
        return if (abi.startsWith("x86_64")) "x64" else "arm64"
    }

    fun presetsForDevice(): List<ArchRootfsPreset> {
        val arch = deviceArch()
        return if (arch == "x64") {
            listOf(
                ArchRootfsPreset(
                    id = "official-x64",
                    title = "Arch Linux Official Bootstrap (x86_64)",
                    description = "Official Arch x86_64 bootstrap tarball (ideal for Android x86_64 emulator)",
                    url = "https://geo.mirror.pkgbuild.com/iso/latest/archlinux-bootstrap-x86_64.tar.zst",
                    arch = "x64",
                    mirror = "https://geo.mirror.pkgbuild.com/\$repo/os/\$arch",
                ),
                ArchRootfsPreset(
                    id = "tuna-x64",
                    title = "Arch Linux TUNA Mirror (x86_64)",
                    description = "Tsinghua TUNA mirror for fast download in China",
                    url = "https://mirrors.tuna.tsinghua.edu.cn/archlinux/iso/latest/archlinux-bootstrap-x86_64.tar.zst",
                    arch = "x64",
                    mirror = "https://mirrors.tuna.tsinghua.edu.cn/archlinux/\$repo/os/\$arch",
                ),
            )
        } else {
            listOf(
                ArchRootfsPreset(
                    id = "official-arm64",
                    title = "Arch Linux ARM Official (aarch64)",
                    description = "Official Arch Linux ARM minimal rootfs; install full dev tools online via pacman",
                    url = "http://os.archlinuxarm.org/os/ArchLinuxARM-aarch64-latest.tar.gz",
                    arch = "arm64",
                    mirror = "http://mirror.archlinuxarm.org/\$arch/\$repo",
                ),
                ArchRootfsPreset(
                    id = "tuna-arm64",
                    title = "Arch Linux ARM TUNA Mirror (aarch64)",
                    description = "Tsinghua TUNA mirror for fast download in China",
                    url = "https://mirrors.tuna.tsinghua.edu.cn/archlinuxarm/os/ArchLinuxARM-aarch64-latest.tar.gz",
                    arch = "arm64",
                    mirror = "https://mirrors.tuna.tsinghua.edu.cn/archlinuxarm/\$arch/\$repo",
                ),
            )
        }
    }

    val recommendedPackages = listOf(
        "git",
        "openssh",
        "ripgrep",
        "vim",
        "tmux",
        "python",
        "nodejs",
        "npm",
        "base-devel",
    )
}

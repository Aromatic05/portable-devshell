import {
    chmodSync,
    copyFileSync,
    cpSync,
    existsSync,
    mkdirSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { cpus } from "node:os";
import { resolve } from "node:path";

import {
    createAndroidTargets,
    finalizeAndroidBinary,
    parseAndroidBuildArgs,
    repoRoot,
    runAndroidBuildCommand,
} from "./android-build-common.mjs";
import { ANDROID_API_LEVEL, resolveAndroidNdkRoot } from "./android-ndk.mjs";

// Pinned Termux PRoot (Android-patched fork) + Samba talloc sources with SHA-256 verification.
const PROOT_COMMIT = "c0b2d098469a64a88c0a7e240b1a1dc252988cdb";
const PROOT_TARBALL_URL = `https://github.com/termux/proot/archive/${PROOT_COMMIT}.tar.gz`;
const PROOT_TARBALL_SHA256 = "192da4ee65a8ee73768069ba232c706f97a2002864e6d29ea35024075529abfd";

const TALLOC_VERSION = "2.4.2";
const TALLOC_TARBALL_URL = `https://www.samba.org/ftp/talloc/talloc-${TALLOC_VERSION}.tar.gz`;
const TALLOC_TARBALL_SHA256 = "85ecf9e465e20f98f9950a52e9a411e14320bc555fa257d87697b7e7a9b1d8a6";

const TARGETS = createAndroidTargets("devshell-proot");
const { outputDirectory, target, verifyElf } = parseAndroidBuildArgs(
    process.argv.slice(2),
    TARGETS,
    "android proot",
);

const ndkRoot = resolveAndroidNdkRoot(process.env);
if (ndkRoot === undefined) {
    throw new Error(
        `Android NDK is required to build ${target.key}. Set ANDROID_NDK_HOME, NDK_HOME, or install an NDK under ANDROID_HOME/ndk.`,
    );
}

const hostTag = androidNdkHostTag();
const ndkBinDir = resolve(ndkRoot, "toolchains", "llvm", "prebuilt", hostTag, "bin");
const cc = resolve(ndkBinDir, `${target.androidTriple}${ANDROID_API_LEVEL}-clang`);
const ar = resolve(ndkBinDir, "llvm-ar");
const objcopy = resolve(ndkBinDir, "llvm-objcopy");
const objdump = resolve(ndkBinDir, "llvm-objdump");
const strip = resolve(ndkBinDir, "llvm-strip");

for (const tool of [cc, ar, objcopy, objdump, strip]) {
    if (!existsSync(tool)) {
        throw new Error(`Android NDK tool not found: ${tool}`);
    }
}

const cacheDir = resolve(repoRoot, "target", "android-proot-cache");
mkdirSync(cacheDir, { recursive: true });

const prootTarball = resolve(cacheDir, `proot-${PROOT_COMMIT}.tar.gz`);
const tallocTarball = resolve(cacheDir, `talloc-${TALLOC_VERSION}.tar.gz`);
ensureDownloaded(PROOT_TARBALL_URL, prootTarball, PROOT_TARBALL_SHA256);
ensureDownloaded(TALLOC_TARBALL_URL, tallocTarball, TALLOC_TARBALL_SHA256);

const prootExtractDir = resolve(cacheDir, `proot-${PROOT_COMMIT}`);
if (!existsSync(resolve(prootExtractDir, "src", "GNUmakefile"))) {
    rmSync(prootExtractDir, { force: true, recursive: true });
    runAndroidBuildCommand("tar", ["-xzf", prootTarball, "-C", cacheDir]);
}
const tallocExtractDir = resolve(cacheDir, `talloc-${TALLOC_VERSION}`);
if (!existsSync(resolve(tallocExtractDir, "talloc.c"))) {
    rmSync(tallocExtractDir, { force: true, recursive: true });
    runAndroidBuildCommand("tar", ["-xzf", tallocTarball, "-C", cacheDir]);
}

const buildDir = resolve(repoRoot, "target", target.rustTarget, "proot-build");
const incDir = resolve(buildDir, "inc");
const libDir = resolve(buildDir, "lib");
const prootBuildTree = resolve(buildDir, "proot");

rmSync(buildDir, { force: true, recursive: true });
mkdirSync(incDir, { recursive: true });
mkdirSync(libDir, { recursive: true });

// Minimal POSIX/Android Bionic replace.h for standalone static libtalloc.a.
writeFileSync(
    resolve(incDir, "replace.h"),
    `#ifndef _DEVSHELL_TALLOC_REPLACE_H
#define _DEVSHELL_TALLOC_REPLACE_H
#include <errno.h>
#include <limits.h>
#include <stdarg.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/types.h>
#include <unistd.h>
#define TALLOC_BUILD_VERSION_MAJOR 2
#define TALLOC_BUILD_VERSION_MINOR 4
#define TALLOC_BUILD_VERSION_RELEASE 2
#define HAVE_SYS_AUXV_H 1
#define HAVE_GETAUXVAL 1
#define HAVE_STRNLEN 1
#define HAVE_VASPRINTF 1
#define HAVE_VA_COPY 1
#define HAVE_CONSTRUCTOR_ATTRIBUTE 1
#ifndef MIN
#define MIN(a,b) ((a)<(b)?(a):(b))
#endif
#ifndef MAX
#define MAX(a,b) ((a)>(b)?(a):(b))
#endif
#define discard_const_p(type, ptr) ((type *)(ptr))
#endif
`,
    "utf8",
);
copyFileSync(resolve(tallocExtractDir, "talloc.h"), resolve(incDir, "talloc.h"));

// 1. Build static libtalloc.a
const tallocObj = resolve(buildDir, "talloc.o");
const tallocLib = resolve(libDir, "libtalloc.a");
runAndroidBuildCommand(cc, [
    "-O2",
    "-fPIC",
    `-I${incDir}`,
    `-I${tallocExtractDir}`,
    "-c",
    resolve(tallocExtractDir, "talloc.c"),
    "-o",
    tallocObj,
]);
runAndroidBuildCommand(ar, ["rcs", tallocLib, tallocObj]);

// 2. Copy proot source tree and fix missing <string.h> in ashmem_memfd.c for NDK clang 18+
cpSync(prootExtractDir, prootBuildTree, { recursive: true });
const ashmemPath = resolve(prootBuildTree, "src", "extension", "ashmem_memfd", "ashmem_memfd.c");
const ashmemSource = readFileSync(ashmemPath, "utf8");
if (!ashmemSource.includes("<string.h>")) {
    writeFileSync(ashmemPath, `#include <string.h>\n${ashmemSource}`, "utf8");
}

// Android owns the tracer; killing it must also terminate every guest process.
const traceeEventPath = resolve(prootBuildTree, "src", "tracee", "event.c");
const traceeEvent = readFileSync(traceeEventPath, "utf8");
const traceExitOption = "PTRACE_O_TRACEEXIT);";
const fatalSignal = "\t\tcase SIGQUIT:";
if (
    traceeEvent.split(traceExitOption).length !== 2 ||
    traceeEvent.split(fatalSignal).length !== 2
) {
    throw new Error("Could not locate PRoot's default ptrace options");
}
writeFileSync(
    traceeEventPath,
    traceeEvent
        .replace(traceExitOption, "PTRACE_O_TRACEEXIT | PTRACE_O_EXITKILL);")
        // Android Process.destroy() sends SIGTERM, which upstream PRoot ignores.
        .replace(fatalSignal, `\t\tcase SIGTERM:\n${fatalSignal}`),
    "utf8",
);

// Android's app seccomp policy can reject legacy rename(2) on x86_64.
// Normalize it before PRoot snapshots the original syscall and translates paths.
const syscallPath = resolve(prootBuildTree, "src", "syscall", "syscall.c");
const syscallSource = readFileSync(syscallPath, "utf8");
const saveOriginalRegs = "\t\t\tsave_current_regs(tracee, ORIGINAL);";
if (syscallSource.split(saveOriginalRegs).length !== 2) {
    throw new Error("Could not locate the PRoot syscall translation entry");
}
writeFileSync(
    syscallPath,
    `#include <fcntl.h>\n${syscallSource.replace(
        saveOriginalRegs,
        `\t\t\tif (get_sysnum(tracee, CURRENT) == PR_rename) {
\t\t\t\tset_sysnum(tracee, PR_renameat);
\t\t\t\tpoke_reg(tracee, SYSARG_4, peek_reg(tracee, CURRENT, SYSARG_2));
\t\t\t\tpoke_reg(tracee, SYSARG_3, AT_FDCWD);
\t\t\t\tpoke_reg(tracee, SYSARG_2, peek_reg(tracee, CURRENT, SYSARG_1));
\t\t\t\tpoke_reg(tracee, SYSARG_1, AT_FDCWD);
\t\t\t}
${saveOriginalRegs}`,
    )}`,
    "utf8",
);

// 3. Cross-compile termux/proot with 16KB page alignment and static libtalloc
const jobs = Math.max(1, cpus().length);
runAndroidBuildCommand("make", [
    "-C",
    resolve(prootBuildTree, "src"),
    `CC=${cc}`,
    `OBJCOPY=${objcopy}`,
    `OBJDUMP=${objdump}`,
    `STRIP=${strip}`,
    "HAS_LOADER_32BIT=",
    `CPPFLAGS=-I${incDir} -D_FILE_OFFSET_BITS=64 -D_GNU_SOURCE -I.`,
    "CFLAGS=-O2 -fPIC -Wno-unused-parameter -Wno-sign-compare -Wno-missing-field-initializers -Wno-deprecated-declarations",
    `LDFLAGS=-L${libDir} -ltalloc -Wl,-z,noexecstack -Wl,-z,max-page-size=16384`,
    `-j${jobs}`,
    "proot",
]);

const builtBinary = resolve(prootBuildTree, "src", "proot");
if (!existsSync(builtBinary)) {
    throw new Error(`proot binary missing after build: ${builtBinary}`);
}
runAndroidBuildCommand(strip, ["--strip-unneeded", builtBinary]);

const releaseTargetDir = resolve(repoRoot, "target", target.rustTarget, "release");
mkdirSync(releaseTargetDir, { recursive: true });
const stagedBinary = resolve(releaseTargetDir, "devshell-proot");
copyFileSync(builtBinary, stagedBinary);
chmodSync(stagedBinary, 0o755);

finalizeAndroidBinary({
    binaryPath: stagedBinary,
    label: "proot",
    outputDirectory,
    target,
    verifyElf,
});

function ensureDownloaded(url, destPath, expectedSha256) {
    if (existsSync(destPath)) {
        if (sha256File(destPath) === expectedSha256) return;
        rmSync(destPath, { force: true });
    }
    runAndroidBuildCommand("curl", [
        "-fsSL",
        "--retry",
        "3",
        "--retry-delay",
        "2",
        "-o",
        destPath,
        url,
    ]);
    const actual = sha256File(destPath);
    if (actual !== expectedSha256) {
        rmSync(destPath, { force: true });
        throw new Error(`SHA-256 mismatch for ${url}: expected ${expectedSha256}, got ${actual}`);
    }
}

function sha256File(filePath) {
    return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function androidNdkHostTag() {
    switch (process.platform) {
        case "linux":
            return "linux-x86_64";
        case "darwin":
            return "darwin-x86_64";
        case "win32":
            return "windows-x86_64";
        default:
            throw new Error(`unsupported Android NDK host platform: ${process.platform}`);
    }
}

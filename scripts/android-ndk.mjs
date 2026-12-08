import { existsSync, readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

export const ANDROID_API_LEVEL = "28";

const ELF_MAGIC = [0x7f, 0x45, 0x4c, 0x46];
const ELFCLASS64 = 2;
const ELFDATA2LSB = 1;
const PT_LOAD = 1;
const MIN_ANDROID_PAGE_ALIGN = 16384n;

export const ELF_MACHINES = {
    arm64: 183, // EM_AARCH64
    x64: 62, // EM_X86_64
};

export function ensureAndroidNdkBuild(baseEnvironment, target) {
    const environment = { ...baseEnvironment };
    const envTargetLower = target.rustTarget.replaceAll("-", "_");
    const envTargetUpper = envTargetLower.toUpperCase();
    const linkerKey = `CARGO_TARGET_${envTargetUpper}_LINKER`;
    const ccKey = `CC_${envTargetLower}`;
    const arKey = `AR_${envTargetLower}`;

    if (environment[linkerKey] && environment[ccKey] && environment[arKey]) {
        return environment;
    }

    const ndkRoot = resolveAndroidNdkRoot(environment);
    if (ndkRoot === undefined) {
        throw new Error(
            `Android NDK is required to build ${target.key}. Set ANDROID_NDK_HOME, NDK_HOME, or install an NDK under ANDROID_HOME/ndk.`,
        );
    }

    const hostTag = androidNdkHostTag();
    const binDirectory = resolve(
        ndkRoot,
        "toolchains",
        "llvm",
        "prebuilt",
        hostTag,
        "bin",
    );
    const clangExtension = process.platform === "win32" ? ".cmd" : "";
    const arExtension = process.platform === "win32" ? ".exe" : "";
    const clang = resolve(
        binDirectory,
        `${target.androidTriple}${ANDROID_API_LEVEL}-clang${clangExtension}`,
    );
    const ar = resolve(binDirectory, `llvm-ar${arExtension}`);
    if (!existsSync(clang)) {
        throw new Error(
            `Android NDK compiler not found for ${target.key}: ${clang}`,
        );
    }

    environment[linkerKey] = environment[linkerKey] ?? clang;
    environment[ccKey] = environment[ccKey] ?? clang;
    if (existsSync(ar)) {
        environment[arKey] = environment[arKey] ?? ar;
    }
    return environment;
}

export function resolveAndroidNdkRoot(environment) {
    for (const key of [
        "ANDROID_NDK_HOME",
        "ANDROID_NDK_ROOT",
        "ANDROID_NDK_LATEST_HOME",
        "NDK_HOME",
    ]) {
        const value = environment[key];
        if (value && existsSync(value)) {
            return value;
        }
    }
    for (const sdkKey of ["ANDROID_HOME", "ANDROID_SDK_ROOT"]) {
        const sdkRoot = environment[sdkKey];
        if (!sdkRoot) continue;
        const ndkParent = resolve(sdkRoot, "ndk");
        if (!existsSync(ndkParent)) continue;
        const versions = readdirSync(ndkParent, { withFileTypes: true })
            .filter((entry) => entry.isDirectory())
            .map((entry) => entry.name)
            .sort((left, right) =>
                right.localeCompare(left, undefined, { numeric: true }),
            );
        if (versions.length > 0) {
            return resolve(ndkParent, versions[0]);
        }
    }
    return undefined;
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
            throw new Error(
                `unsupported Android NDK host platform: ${process.platform}`,
            );
    }
}

/**
 * Inspects an ELF64 little-endian binary and verifies its machine architecture
 * and that every PT_LOAD segment has p_align >= 16384 (16 KB page alignment for Android 15+).
 */
export function verifyElf16KbAlignment(binaryPath, expectedArch) {
    const bytes = readFileSync(binaryPath);
    if (bytes.length < 64) {
        throw new Error(`ELF binary is truncated: ${binaryPath}`);
    }
    for (let i = 0; i < 4; i += 1) {
        if (bytes[i] !== ELF_MAGIC[i]) {
            throw new Error(`not a valid ELF binary: ${binaryPath}`);
        }
    }
    if (bytes[4] !== ELFCLASS64 || bytes[5] !== ELFDATA2LSB) {
        throw new Error(`expected 64-bit little-endian ELF: ${binaryPath}`);
    }
    const machine = bytes.readUInt16LE(18);
    if (expectedArch !== undefined) {
        const expectedMachine = ELF_MACHINES[expectedArch];
        if (expectedMachine === undefined) {
            throw new Error(`unsupported expected ELF arch: ${expectedArch}`);
        }
        if (machine !== expectedMachine) {
            throw new Error(
                `ELF machine mismatch for ${binaryPath}: expected ${expectedArch} (${expectedMachine}), got ${machine}`,
            );
        }
    }

    const phoff = Number(bytes.readBigUInt64LE(32));
    const phentsize = bytes.readUInt16LE(54);
    const phnum = bytes.readUInt16LE(56);
    if (phentsize < 56 || phnum === 0 || phoff + phentsize * phnum > bytes.length) {
        throw new Error(`invalid ELF program header table: ${binaryPath}`);
    }

    let loadCount = 0;
    let minAlign = null;
    for (let index = 0; index < phnum; index += 1) {
        const offset = phoff + index * phentsize;
        const pType = bytes.readUInt32LE(offset);
        if (pType !== PT_LOAD) continue;
        loadCount += 1;
        const pAlign = bytes.readBigUInt64LE(offset + 48);
        if (minAlign === null || pAlign < minAlign) {
            minAlign = pAlign;
        }
        if (pAlign < MIN_ANDROID_PAGE_ALIGN) {
            throw new Error(
                `ELF PT_LOAD #${loadCount} in ${binaryPath} has p_align=${pAlign}, below required 16384 (16 KB)`,
            );
        }
    }
    if (loadCount === 0) {
        throw new Error(`ELF binary contains no PT_LOAD segments: ${binaryPath}`);
    }
    return { loadCount, machine, minAlign: Number(minAlign) };
}

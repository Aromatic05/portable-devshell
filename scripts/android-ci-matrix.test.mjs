import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { ELF_MACHINES, verifyElf16KbAlignment } from "./android-ndk.mjs";

const ciWorkflowPath = fileURLToPath(
    new URL("../.github/workflows/ci.yml", import.meta.url),
);

function buildMinimalElf64({ machine, pAlign }) {
    const buf = Buffer.alloc(64 + 56, 0);
    // ELF magic + 64-bit + little-endian + version 1
    buf[0] = 0x7f;
    buf[1] = 0x45;
    buf[2] = 0x4c;
    buf[3] = 0x46;
    buf[4] = 2;
    buf[5] = 1;
    buf[6] = 1;
    buf.writeUInt16LE(machine, 18); // e_machine
    buf.writeBigUInt64LE(64n, 32); // e_phoff
    buf.writeUInt16LE(56, 54); // e_phentsize
    buf.writeUInt16LE(1, 56); // e_phnum
    // Program header 0: PT_LOAD (1), p_align at offset +48
    buf.writeUInt32LE(1, 64);
    buf.writeBigUInt64LE(BigInt(pAlign), 64 + 48);
    return buf;
}

test("verifyElf16KbAlignment accepts 16KB-aligned arm64/x64 ELF64 and rejects 4KB or mismatched arch", () => {
    const dir = mkdtempSync(join(tmpdir(), "devshell-elf-test-"));
    try {
        const arm64Ok = join(dir, "arm64-16k");
        writeFileSync(
            arm64Ok,
            buildMinimalElf64({ machine: ELF_MACHINES.arm64, pAlign: 16384 }),
        );
        const res = verifyElf16KbAlignment(arm64Ok, "arm64");
        assert.equal(res.machine, ELF_MACHINES.arm64);
        assert.equal(res.minAlign, 16384);
        assert.equal(res.loadCount, 1);

        assert.throws(
            () => verifyElf16KbAlignment(arm64Ok, "x64"),
            /ELF machine mismatch/u,
        );

        const x64Bad = join(dir, "x64-4k");
        writeFileSync(
            x64Bad,
            buildMinimalElf64({ machine: ELF_MACHINES.x64, pAlign: 4096 }),
        );
        assert.throws(
            () => verifyElf16KbAlignment(x64Bad, "x64"),
            /below required 16384/u,
        );
    } finally {
        rmSync(dir, { force: true, recursive: true });
    }
});

test("development CI includes Android native cross-compile, 16KB ELF check, Gradle tests, lint, and APK build", () => {
    const workflow = readFileSync(ciWorkflowPath, "utf8").replaceAll("\r\n", "\n");
    const androidStart = workflow.indexOf("    verify-android:\n");
    assert.ok(androidStart > 0, "ci.yml must define verify-android job");
    const androidJob = workflow.slice(androidStart);
    assert.match(androidJob, /aarch64-linux-android x86_64-linux-android/u);
    assert.match(androidJob, /aarch64-unknown-linux-musl x86_64-unknown-linux-musl/u);
    assert.match(androidJob, /pnpm build:worker linux-arm64 --output-dir \.\/ci-artifacts/u);
    assert.match(androidJob, /pnpm build:worker linux-x64 --output-dir \.\/ci-artifacts/u);
    assert.match(androidJob, /pnpm build:worker android-arm64 --verify-elf/u);
    assert.match(androidJob, /pnpm build:worker android-x64 --verify-elf/u);
    assert.match(
        androidJob,
        /pnpm build:android-container android-arm64 --verify-elf/u,
    );
    assert.match(
        androidJob,
        /pnpm build:android-container android-x64 --verify-elf/u,
    );
    assert.match(
        androidJob,
        /pnpm build:android-proot android-arm64 --verify-elf/u,
    );
    assert.match(
        androidJob,
        /pnpm build:android-proot android-x64 --verify-elf/u,
    );
    assert.match(
        androidJob,
        /\.\/android\/gradlew -p android testArm64DebugUnitTest testX64DebugUnitTest lintArm64Debug lintX64Debug assembleDebug/u,
    );
    assert.match(androidJob, /-PnativeAssetsDir="\$PWD\/ci-artifacts"/u);
    assert.match(androidJob, /bash \.\/scripts\/package-android-apks\.sh debug \.\/ci-artifacts/u);
});

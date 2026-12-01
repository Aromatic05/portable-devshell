import assert from "node:assert/strict";
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
    hasDevTagGateProof,
    prepareDevTagGateArtifactDirectory,
    runDevTagGate,
    writeDevTagGateProof,
} from "./run-dev-tag-gate.mjs";
import {
    createCommonCiShardSteps,
    createCommonCiSteps,
    createDevelopmentCiSteps,
    createPlatformContractCiShardSteps,
    createPlatformContractCiSteps,
    createTargetCiSteps,
    runCiSteps,
    runDevelopmentCi,
} from "./run-development-ci.mjs";

test("development CI runs every step before reporting aggregate failure", () => {
    const invoked = [];
    const result = runCiSteps(
        [
            { args: [], command: "first", name: "first" },
            { args: [], command: "second", name: "second" },
            { args: [], command: "third", name: "third" },
        ],
        {
            execute(step) {
                invoked.push(step.name);
                return { status: step.name === "second" ? 7 : 0 };
            },
            log() {},
        },
    );

    assert.deepEqual(invoked, ["first", "second", "third"]);
    assert.equal(result.ok, false);
    assert.deepEqual(result.failures, [{ name: "second", status: 7 }]);
});

test("development CI continues after an executor throws", () => {
    const invoked = [];
    const result = runCiSteps(
        [{ name: "first" }, { name: "second" }, { name: "third" }],
        {
            execute(step) {
                invoked.push(step.name);
                if (step.name === "second") {
                    throw new Error("boom");
                }
                return { status: 0 };
            },
            log() {},
        },
    );

    assert.deepEqual(invoked, ["first", "second", "third"]);
    assert.deepEqual(result.failures, [{ name: "second", status: 1 }]);
});

test("common CI owns source correctness without rebuilding release assets", () => {
    const steps = createCommonCiSteps("linux");
    const names = steps.map((step) => step.name);
    assert.deepEqual(names, [
        "Compatibility expiry",
        "Script tests",
        "Lint",
        "Build",
        "Typecheck",
        "Rust workspace tests",
        "Worker process contract tests",
        "Prepare test Worker",
        "Package tests",
    ]);
    assert.equal(names.includes("Build native Worker"), false);
    assert.equal(names.includes("Package native application"), false);
    assert.equal(
        steps.find((step) => step.name === "Package tests")?.env?.CI,
        "false",
    );
});

test("Windows common CI keeps source correctness and excludes only native process contracts", () => {
    const directory = mkdtempSync(join(tmpdir(), "devshell-ci-plan-"));
    const pnpmCli = join(directory, "pnpm.cjs");
    writeFileSync(pnpmCli, "");
    const previous = process.env.PORTABLE_DEVSHELL_PNPM_CLI;
    process.env.PORTABLE_DEVSHELL_PNPM_CLI = pnpmCli;
    try {
        const names = createCommonCiSteps("win32").map((step) => step.name);
        assert.deepEqual(names, [
            "Compatibility expiry",
            "Script tests",
            "Lint",
            "Build",
            "Typecheck",
            "Rust workspace tests",
            "Prepare test Worker",
            "Package tests",
        ]);
        assert.equal(names.includes("Worker process contract tests"), false);
    } finally {
        if (previous === undefined) {
            delete process.env.PORTABLE_DEVSHELL_PNPM_CLI;
        } else {
            process.env.PORTABLE_DEVSHELL_PNPM_CLI = previous;
        }
        rmSync(directory, { force: true, recursive: true });
    }
});

test("Unix target CI proves the native deliverable without rerunning common correctness", () => {
    const names = createTargetCiSteps("darwin-x64", "darwin").map(
        (step) => step.name,
    );
    assert.deepEqual(names, [
        "Build",
        "Build native Worker",
        "Worker daemon smoke",
        "Reverse worker PTY smoke",
        "Client and local instance smoke",
        "Package native application",
        "Application package smoke",
        "Unix release installer smoke",
    ]);
    for (const commonOnly of [
        "Lint",
        "Typecheck",
        "Rust workspace tests",
        "Package tests",
    ]) {
        assert.equal(names.includes(commonOnly), false);
    }
});

test("common CI shards partition static/rust, non-control packages, and control tests", () => {
    assert.deepEqual(
        createCommonCiShardSteps("static-rust", "linux").map((step) => step.name),
        [
            "Compatibility expiry",
            "Script tests",
            "Lint",
            "Build",
            "Typecheck",
            "Rust workspace tests",
            "Worker process contract tests",
        ],
    );
    const packages = createCommonCiShardSteps("packages", "linux");
    assert.deepEqual(
        packages.map((step) => step.name),
        ["Build", "Prepare test Worker", "Package tests (non-control)"],
    );
    assert.equal(packages.at(-1)?.env?.CI, "false");
    const control = createCommonCiShardSteps("control", "linux");
    assert.deepEqual(
        control.map((step) => step.name),
        ["Build", "Prepare test Worker", "Control package tests"],
    );
    assert.equal(control.at(-1)?.env?.CI, "false");
    assert.throws(
        () => createCommonCiShardSteps("unknown", "linux"),
        /Unknown common CI shard/u,
    );
});

test("macOS platform contract shards partition rust, non-control packages, and control tests", () => {
    const rust = createPlatformContractCiShardSteps("rust", "darwin");
    assert.deepEqual(
        rust.map((step) => step.name),
        ["Build", "Rust workspace tests", "Worker process contract tests"],
    );
    assert.equal(rust[1]?.env?.RUST_TEST_NOCAPTURE, "1");
    assert.deepEqual(
        createPlatformContractCiShardSteps("packages", "darwin").map(
            (step) => step.name,
        ),
        ["Build", "Prepare test Worker", "Package tests (non-control)"],
    );
    assert.deepEqual(
        createPlatformContractCiShardSteps("control", "darwin").map(
            (step) => step.name,
        ),
        ["Build", "Prepare test Worker", "Control package tests"],
    );
    assert.throws(
        () => createPlatformContractCiShardSteps("rust", "win32"),
        /requires a Unix host/u,
    );
    assert.throws(
        () => createPlatformContractCiShardSteps("unknown", "darwin"),
        /Unknown platform contract CI shard/u,
    );
});

test("macOS platform contract retains OS-sensitive package Rust and Process Host behavior on one architecture", () => {
    const steps = createPlatformContractCiSteps("darwin");
    const names = steps.map((step) => step.name);
    assert.deepEqual(names, [
        "Build",
        "Rust workspace tests",
        "Worker process contract tests",
        "Prepare test Worker",
        "Package tests",
    ]);
    assert.equal(
        steps.find((step) => step.name === "Package tests")?.env?.CI,
        "false",
    );
});

test("Linux x64 target CI runs final integration without repeating unit gates", () => {
    const steps = createTargetCiSteps("linux-x64", "linux");
    const names = steps.map((step) => step.name);
    assert.equal(names.at(-1), "Final integration");
    assert.equal(names.at(-2), "Package Agent artifacts");
    assert.equal(names.at(-3), "Unix release installer smoke");
    assert.equal(names.includes("Final acceptance"), false);
    assert.equal(names.includes("Agent package smoke"), false);
    const agent = steps.at(-2);
    assert.deepEqual(agent.args.slice(-4), [
        "package:agent",
        "--",
        "--output-dir",
        "./ci-artifacts",
    ]);
    const integration = steps.at(-1);
    assert.equal(integration.command, "bash");
    assert.deepEqual(integration.args.slice(0, 1), ["-lc"]);
    assert.match(
        integration.args[1],
        /run-final-acceptance\.mjs --integration-only/u,
    );
    assert.equal(
        integration.env.PORTABLE_DEVSHELL_TEST_WORKER_PATH,
        "ci-artifacts/devshell-worker-linux-x64",
    );
});

test("Windows x64 target CI includes installer contract and real release smoke", () => {
    const directory = mkdtempSync(join(tmpdir(), "devshell-ci-plan-"));
    const pnpmCli = join(directory, "pnpm.cjs");
    writeFileSync(pnpmCli, "");
    const previous = process.env.PORTABLE_DEVSHELL_PNPM_CLI;
    process.env.PORTABLE_DEVSHELL_PNPM_CLI = pnpmCli;
    try {
        const names = createTargetCiSteps("windows-x64", "win32").map(
            (step) => step.name,
        );
        assert.deepEqual(names, [
            "Build",
            "Build native Worker",
            "Worker daemon smoke",
            "Reverse worker PTY smoke",
            "Client and local instance smoke",
            "Package native application",
            "Application package smoke",
            "Windows installer contract tests",
            "Windows release installer smoke",
        ]);
    } finally {
        if (previous === undefined) {
            delete process.env.PORTABLE_DEVSHELL_PNPM_CLI;
        } else {
            process.env.PORTABLE_DEVSHELL_PNPM_CLI = previous;
        }
        rmSync(directory, { force: true, recursive: true });
    }
});

test("development CI entrypoint executes the canonical target plan", () => {
    const invoked = [];
    const result = runDevelopmentCi("linux-x64", {
        execute(step) {
            invoked.push({
                args: step.args,
                command: step.command,
                name: step.name,
            });
            return { status: 0 };
        },
        log() {},
        platform: "linux",
    });

    assert.equal(result.ok, true);
    assert.deepEqual(
        invoked,
        createDevelopmentCiSteps("linux-x64", "linux").map((step) => ({
            args: step.args,
            command: step.command,
            name: step.name,
        })),
    );
});

test("local dev tag gate reproduces the complete Linux x64 development gate", () => {
    const invoked = [];
    const result = runDevTagGate({
        execute(step) {
            invoked.push({
                args: step.args,
                command: step.command,
                name: step.name,
            });
            return { status: 0 };
        },
        isWorktreeClean: () => true,
        log() {},
        arch: "x64",
        platform: "linux",
    });

    assert.equal(result.ok, true);
    assert.deepEqual(
        invoked,
        createDevelopmentCiSteps("linux-x64", "linux").map((step) => ({
            args: step.args,
            command: step.command,
            name: step.name,
        })),
    );
});

test("local dev tag gate rejects hosts that cannot reproduce Linux x64 development CI", () => {
    assert.throws(
        () => runDevTagGate({ arch: "arm64", platform: "linux" }),
        /requires a Linux x64 host/u,
    );
});

test("dev tag gate owns an absent or empty artifact directory without deleting existing files", () => {
    const root = mkdtempSync(join(tmpdir(), "pds-dev-gate-artifacts-"));
    const directory = join(root, "ci-artifacts");
    try {
        mkdirSync(directory);
        prepareDevTagGateArtifactDirectory(directory);
        assert.equal(existsSync(directory), false);

        mkdirSync(directory);
        const sentinel = join(directory, "keep.txt");
        writeFileSync(sentinel, "keep\n");
        assert.throws(
            () => prepareDevTagGateArtifactDirectory(directory),
            /absent or empty/u,
        );
        assert.equal(readFileSync(sentinel, "utf8"), "keep\n");
    } finally {
        rmSync(root, { force: true, recursive: true });
    }
});

test("dev tag gate proof is bound to the exact full commit SHA", () => {
    const directory = mkdtempSync(join(tmpdir(), "pds-dev-gate-proof-"));
    const first = "1111111111111111111111111111111111111111";
    const second = "2222222222222222222222222222222222222222";
    try {
        assert.equal(hasDevTagGateProof(first, directory), false);
        writeDevTagGateProof(first, directory);
        assert.equal(
            readFileSync(join(directory, first), "utf8"),
            `${first}\n`,
        );
        assert.equal(hasDevTagGateProof(first, directory), true);
        assert.equal(hasDevTagGateProof(second, directory), false);
    } finally {
        rmSync(directory, { force: true, recursive: true });
    }
});

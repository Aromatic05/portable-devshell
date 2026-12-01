import { spawnSync } from "node:child_process";
import { posix, win32 } from "node:path";
import { pathToFileURL } from "node:url";

import { resolvePnpmCommand } from "./PnpmCommand.mjs";

export function runCiSteps(steps, options = {}) {
    const execute = options.execute ?? executeCiStep;
    const log = options.log ?? console.log;
    const failures = [];

    for (const step of steps) {
        log(`\n===== ${step.name} =====`);
        let result;
        try {
            result = execute(step);
        } catch (error) {
            log(
                error instanceof Error
                    ? (error.stack ?? error.message)
                    : String(error),
            );
            result = { error, status: 1 };
        }
        const status = Number.isInteger(result?.status) ? result.status : 1;
        if (status !== 0) {
            failures.push({ name: step.name, status });
            log(`FAILED: ${step.name} (exit ${status})`);
        } else {
            log(`PASSED: ${step.name}`);
        }
    }

    log("\n===== CI SUMMARY =====");
    if (failures.length === 0) {
        log("All development CI steps passed.");
        return { failures, ok: true };
    }
    for (const failure of failures) {
        log(`FAILED: ${failure.name} (exit ${failure.status})`);
    }
    return { failures, ok: false };
}

function createPnpmStepFactory(platform) {
    const pnpm = resolvePnpmCommand({ platform });
    return (name, args) => ({
        args: [...pnpm.args, ...args],
        command: pnpm.command,
        name,
    });
}

export function createCommonCiSteps(platform = process.platform) {
    const pnpmStep = createPnpmStepFactory(platform);
    const steps = [
        {
            args: ["scripts/check-compat-expiry.mjs"],
            command: process.execPath,
            name: "Compatibility expiry",
        },
        pnpmStep("Script tests", ["test:scripts"]),
        pnpmStep("Lint", ["lint"]),
        pnpmStep("Build", ["build"]),
        pnpmStep("Typecheck", ["typecheck"]),
        {
            args: ["test", "--locked", "--workspace"],
            command: "cargo",
            name: "Rust workspace tests",
        },
    ];
    if (platform !== "win32") {
        steps.push(pnpmStep("Worker process contract tests", ["test:worker:process"]));
    }
    steps.push(
        pnpmStep("Prepare test Worker", ["test:prepare"]),
        {
            ...pnpmStep("Package tests", ["test:packages"]),
            env: { CI: "false" },
        },
    );
    return steps;
}

export function createCommonCiShardSteps(shard, platform = process.platform) {
    const pnpmStep = createPnpmStepFactory(platform);
    if (shard === "static-rust") {
        const steps = [
            {
                args: ["scripts/check-compat-expiry.mjs"],
                command: process.execPath,
                name: "Compatibility expiry",
            },
            pnpmStep("Script tests", ["test:scripts"]),
            pnpmStep("Lint", ["lint"]),
            pnpmStep("Build", ["build"]),
            pnpmStep("Typecheck", ["typecheck"]),
            {
                args: ["test", "--locked", "--workspace"],
                command: "cargo",
                name: "Rust workspace tests",
            },
        ];
        if (platform !== "win32") {
            steps.push(
                pnpmStep("Worker process contract tests", [
                    "test:worker:process",
                ]),
            );
        }
        return steps;
    }
    if (shard === "packages") {
        return [
            pnpmStep("Build", ["build"]),
            pnpmStep("Prepare test Worker", ["test:prepare"]),
            {
                ...pnpmStep("Package tests (non-control)", [
                    "test:packages:non-control",
                ]),
                env: { CI: "false" },
            },
        ];
    }
    if (shard === "control") {
        return [
            pnpmStep("Build", ["build"]),
            pnpmStep("Prepare test Worker", ["test:prepare"]),
            {
                ...pnpmStep("Control package tests", ["test:packages:control"]),
                env: { CI: "false" },
            },
        ];
    }
    throw new Error(`Unknown common CI shard: ${shard}`);
}

export function createPlatformContractCiSteps(platform = process.platform) {
    if (platform === "win32") {
        throw new Error("Platform contract CI requires a Unix host.");
    }
    const pnpmStep = createPnpmStepFactory(platform);
    return [
        pnpmStep("Build", ["build"]),
        {
            args: ["test", "--locked", "--workspace"],
            command: "cargo",
            name: "Rust workspace tests",
            env: { RUST_TEST_NOCAPTURE: "1" },
        },
        pnpmStep("Worker process contract tests", ["test:worker:process"]),
        pnpmStep("Prepare test Worker", ["test:prepare"]),
        {
            ...pnpmStep("Package tests", ["test:packages"]),
            env: { CI: "false" },
        },
    ];
}

export function createPlatformContractCiShardSteps(
    shard,
    platform = process.platform,
) {
    if (platform === "win32") {
        throw new Error("Platform contract CI requires a Unix host.");
    }
    const pnpmStep = createPnpmStepFactory(platform);
    if (shard === "rust") {
        return [
            pnpmStep("Build", ["build"]),
            {
                args: ["test", "--locked", "--workspace"],
                command: "cargo",
                name: "Rust workspace tests",
                env: { RUST_TEST_NOCAPTURE: "1" },
            },
            pnpmStep("Worker process contract tests", ["test:worker:process"]),
        ];
    }
    if (shard === "packages") {
        return [
            pnpmStep("Build", ["build"]),
            pnpmStep("Prepare test Worker", ["test:prepare"]),
            {
                ...pnpmStep("Package tests (non-control)", [
                    "test:packages:non-control",
                ]),
                env: { CI: "false" },
            },
        ];
    }
    if (shard === "control") {
        return [
            pnpmStep("Build", ["build"]),
            pnpmStep("Prepare test Worker", ["test:prepare"]),
            {
                ...pnpmStep("Control package tests", ["test:packages:control"]),
                env: { CI: "false" },
            },
        ];
    }
    throw new Error(`Unknown platform contract CI shard: ${shard}`);
}

export function createTargetCiSteps(target, platform = process.platform) {
    if (typeof target !== "string" || target.length === 0) {
        throw new Error("A native target is required.");
    }
    const pnpmStep = createPnpmStepFactory(platform);
    const pathJoin = platform === "win32" ? win32.join : posix.join;
    const worker = pathJoin(
        "ci-artifacts",
        `devshell-worker-${target}${platform === "win32" ? ".exe" : ""}`,
    );
    const application = pathJoin(
        "ci-artifacts",
        `portable-devshell-app-${target}.tar.gz`,
    );
    const steps = [
        pnpmStep("Build", ["build"]),
        pnpmStep("Build native Worker", [
            "build:worker",
            target,
            "--output-dir",
            "./ci-artifacts",
        ]),
        {
            args: ["./scripts/smoke-worker.mjs", worker],
            command: process.execPath,
            name: "Worker daemon smoke",
        },
        {
            args: ["./scripts/smoke-reverse-worker.mjs", worker],
            command: process.execPath,
            name: "Reverse worker PTY smoke",
        },
        {
            args: ["./scripts/smoke-client.mjs", worker],
            command: process.execPath,
            name: "Client and local instance smoke",
        },
    ];

    if (platform === "win32") {
        steps.push(
            pnpmStep("Package native application", [
                "package:app",
                "--",
                "--target",
                target,
                "--output-dir",
                "./ci-artifacts",
            ]),
            pnpmStep("Application package smoke", [
                "smoke:package",
                "--",
                application,
            ]),
        );
        if (target === "windows-x64") {
            steps.push(
                {
                    args: ["--test", "./scripts/install-release.test.mjs"],
                    command: process.execPath,
                    name: "Windows installer contract tests",
                },
                {
                    args: [
                        "./scripts/smoke-install-release-windows.mjs",
                        application,
                    ],
                    command: process.execPath,
                    name: "Windows release installer smoke",
                },
            );
        }
        return steps;
    }

    steps.push(
        pnpmStep("Package native application", [
            "package:app",
            "--",
            "--target",
            target,
            "--output-dir",
            "./ci-artifacts",
        ]),
        pnpmStep("Application package smoke", [
            "smoke:package",
            "--",
            application,
        ]),
        pnpmStep("Unix release installer smoke", [
            "smoke:install-release",
            "--",
            application,
        ]),
    );

    if (target === "linux-x64") {
        // The release workflow also builds the platform-neutral Agent archive
        // on Linux x64. Exercise that exact packaging path before dev-tagging.
        steps.push(
            pnpmStep("Package Agent artifacts", [
                "package:agent",
                "--",
                "--output-dir",
                "./ci-artifacts",
            ]),
        );
        steps.push({
            args: [
                "-lc",
                "set -o pipefail; node acceptance/run-final-acceptance.mjs --integration-only 2>&1 | tee acceptance.log",
            ],
            command: "bash",
            env: {
                PORTABLE_DEVSHELL_TEST_WORKER_PATH: worker,
            },
            name: "Final integration",
        });
    }
    return steps;
}

export function createDevelopmentCiSteps(target, platform = process.platform) {
    const targetSteps = createTargetCiSteps(target, platform);
    return [...createCommonCiSteps(platform), ...targetSteps];
}

export function runCommonCi(options = {}) {
    const { platform = process.platform, ...runOptions } = options;
    return runCiSteps(createCommonCiSteps(platform), runOptions);
}

export function runCommonCiShard(shard, options = {}) {
    const { platform = process.platform, ...runOptions } = options;
    return runCiSteps(createCommonCiShardSteps(shard, platform), runOptions);
}

export function runPlatformContractCi(options = {}) {
    const { platform = process.platform, ...runOptions } = options;
    return runCiSteps(createPlatformContractCiSteps(platform), runOptions);
}

export function runPlatformContractCiShard(shard, options = {}) {
    const { platform = process.platform, ...runOptions } = options;
    return runCiSteps(
        createPlatformContractCiShardSteps(shard, platform),
        runOptions,
    );
}

export function runTargetCi(target, options = {}) {
    const { platform = process.platform, ...runOptions } = options;
    return runCiSteps(createTargetCiSteps(target, platform), runOptions);
}

export function runDevelopmentCi(target, options = {}) {
    const { platform = process.platform, ...runOptions } = options;
    return runCiSteps(createDevelopmentCiSteps(target, platform), runOptions);
}

function executeCiStep(step) {
    const result = spawnSync(step.command, step.args, {
        env:
            step.env === undefined
                ? process.env
                : { ...process.env, ...step.env },
        shell: false,
        stdio: "inherit",
    });
    if (result.error !== undefined) {
        console.error(result.error);
        return { status: 1 };
    }
    return { status: result.status ?? 1 };
}

if (
    process.argv[1] !== undefined &&
    import.meta.url === pathToFileURL(process.argv[1]).href
) {
    const [mode, target] = process.argv.slice(2);
    let result;
    if (mode === "--common") {
        result = runCommonCi();
    } else if (mode === "--common-shard") {
        result = runCommonCiShard(target);
    } else if (mode === "--platform-contract") {
        result = runPlatformContractCi();
    } else if (mode === "--platform-contract-shard") {
        result = runPlatformContractCiShard(target);
    } else if (mode === "--target") {
        result = runTargetCi(target);
    } else {
        result = runDevelopmentCi(mode);
    }
    if (!result.ok) {
        process.exitCode = 1;
    }
}

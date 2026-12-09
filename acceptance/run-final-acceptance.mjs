import { pathToFileURL } from "node:url";

import { runCiSteps } from "../scripts/run-development-ci.mjs";
import { resolvePreparedWorker, runCommand } from "./AcceptanceSupport.mjs";

export function createIntegrationSteps(state) {
    return [
        {
            name: "Resolve prepared Worker",
            run() {
                state.env = {
                    ...process.env,
                    PORTABLE_DEVSHELL_TEST_WORKER_PATH: resolvePreparedWorker(),
                };
            },
        },
        {
            name: "Real Worker smoke",
            run: () =>
                runCommand(
                    process.execPath,
                    ["acceptance/run-real-worker-smoke.mjs"],
                    { env: state.env, inherit: true },
                ),
        },
        {
            name: "MCP smoke",
            run: () =>
                runCommand(process.execPath, ["acceptance/run-mcp-smoke.mjs"], {
                    env: state.env,
                    inherit: true,
                }),
        },
        {
            name: "Invite enrollment smoke",
            run: () =>
                runCommand(
                    process.execPath,
                    ["acceptance/run-invite-enrollment-smoke.mjs"],
                    { env: state.env, inherit: true },
                ),
        },
        {
            name: "Reverse migration smoke",
            run: () =>
                runCommand(
                    process.execPath,
                    ["acceptance/run-reverse-migration-smoke.mjs"],
                    { env: state.env, inherit: true },
                ),
        },
        {
            name: "Artifact share smoke",
            run: () =>
                runCommand(
                    process.execPath,
                    ["acceptance/run-artifact-share-smoke.mjs"],
                    { env: state.env, inherit: true },
                ),
        },
        {
            name: "Long process handoff smoke",
            run: () =>
                runCommand(
                    process.execPath,
                    ["acceptance/run-long-process-handoff-smoke.mjs"],
                    {
                        env: state.env,
                        inherit: true,
                        timeoutMs: 300_000,
                    },
                ),
        },
        {
            name: "Web browser smoke",
            run: () =>
                runCommand(
                    process.execPath,
                    ["acceptance/run-web-browser-smoke.mjs"],
                    { env: state.env, inherit: true },
                ),
        },
    ];
}

function runAcceptanceSteps(steps) {
    return runCiSteps(steps, {
        execute(step) {
            step.run();
            return { status: 0 };
        },
    });
}

export function runFinalIntegration() {
    const state = { env: { ...process.env } };
    return runAcceptanceSteps(createIntegrationSteps(state));
}

export function runFinalAcceptance() {
    const state = { env: { ...process.env } };
    const steps = [
        {
            name: "Compatibility expiry",
            run: () =>
                runCommand(process.execPath, ["scripts/check-compat-expiry.mjs"], {
                    inherit: true,
                }),
        },
        {
            name: "Build packages",
            run: () => runCommand("pnpm", ["build"], { inherit: true }),
        },
        {
            name: "Typecheck packages",
            run: () => runCommand("pnpm", ["typecheck"], { inherit: true }),
        },
        {
            name: "Build Rust workspace",
            run: () =>
                runCommand("cargo", ["build", "--locked", "--workspace"], {
                    inherit: true,
                }),
        },
        {
            name: "Resolve prepared Worker",
            run() {
                state.env = {
                    ...process.env,
                    PORTABLE_DEVSHELL_TEST_WORKER_PATH: resolvePreparedWorker(),
                };
            },
        },
        {
            name: "Package tests",
            run: () =>
                runCommand("pnpm", ["test"], { env: state.env, inherit: true }),
        },
        {
            name: "Rust workspace tests",
            run: () =>
                runCommand("cargo", ["test", "--locked", "--workspace"], {
                    inherit: true,
                }),
        },
        {
            name: "Process Host contracts",
            run() {
                if (process.platform !== "win32") {
                    runCommand("pnpm", ["test:worker:process"], {
                        env: state.env,
                        inherit: true,
                    });
                }
            },
        },
        ...createIntegrationSteps(state).slice(1),
    ];
    return runAcceptanceSteps(steps);
}

if (
    process.argv[1] !== undefined &&
    import.meta.url === pathToFileURL(process.argv[1]).href
) {
    const result = process.argv.includes("--integration-only")
        ? runFinalIntegration()
        : runFinalAcceptance();
    if (!result.ok) {
        process.exitCode = 1;
    }
}

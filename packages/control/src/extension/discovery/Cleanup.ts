import { rm } from "node:fs/promises";

import type { ExtensionModule } from "@portable-devshell/extension";

import type {
    ExtensionDatabaseRuntime,
    ExtensionProcessRuntime,
    ExtensionWorkerRuntime,
} from "../api/cap/index.js";
import type { ExtensionWorkerProcessControl } from "../api/cap/worker/Process.js";
import type { ExtensionConfigRuntime } from "../api/cap/config/index.js";
import type { ExtensionSandboxHost } from "../sandbox/bridge/index.js";

interface CommonCleanupInput {
    config?: ExtensionConfigRuntime;
    database: ExtensionDatabaseRuntime;
    processes: ExtensionProcessRuntime;
    runtimeDirectory: string;
    workerDelegate: ExtensionWorkerRuntime;
    workerExecute: ExtensionWorkerRuntime;
    workerProcesses: ExtensionWorkerProcessControl;
}

async function runCleanupSteps(steps: readonly (() => unknown)[]): Promise<unknown[]> {
    const failures: unknown[] = [];
    for (const step of steps) {
        try {
            await step();
        } catch (error) {
            failures.push(error);
        }
    }
    return failures;
}

function commonSteps(input: CommonCleanupInput, closeConfigFirst: boolean): (() => unknown)[] {
    const closeConfig = () => input.config?.close();
    const closeProcs = () => input.processes.closeAll();
    return [
        () => input.database.closeAll(),
        ...(closeConfigFirst ? [closeConfig, closeProcs] : [closeProcs, closeConfig]),
        () => input.workerDelegate.closeAll(),
        () => input.workerExecute.closeAll(),
        () => input.workerProcesses.closeAll(),
        () => rm(input.runtimeDirectory, { force: true, recursive: true }),
    ];
}

function throwFailures(failures: unknown[], message: string): void {
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new AggregateError(failures, message);
}

export async function throwInProcessActivationFailure(
    error: unknown,
    input: CommonCleanupInput & {
        extensionId: string;
        module?: ExtensionModule;
        releaseHostModules?: () => void;
    },
): Promise<never> {
    const failures = await runCleanupSteps([
        () => input.module?.deactivate?.(),
        ...commonSteps(input, false),
        () => input.releaseHostModules?.(),
    ]);
    if (failures.length === 0) throw error;
    throw new AggregateError(
        [error, ...failures],
        `Extension ${input.extensionId} activation failed and candidate cleanup was incomplete.`,
    );
}

export async function disposeInProcessGeneration(
    input: CommonCleanupInput & {
        module: ExtensionModule;
        releaseHostModules: () => void;
    },
): Promise<void> {
    const failures = await runCleanupSteps([
        () => input.module.deactivate?.(),
        ...commonSteps(input, true),
        () => input.releaseHostModules(),
    ]);
    throwFailures(failures, "Extension generation cleanup failed.");
}

export async function throwSandboxActivationFailure(
    error: unknown,
    input: CommonCleanupInput & { extensionId: string; sandbox?: ExtensionSandboxHost },
): Promise<never> {
    const failures = await runCleanupSteps([
        () => input.sandbox?.dispose(),
        ...commonSteps(input, false),
    ]);
    if (failures.length === 0) throw error;
    throw new AggregateError(
        [error, ...failures],
        `Extension ${input.extensionId} sandbox activation failed and candidate cleanup was incomplete.`,
    );
}

export async function disposeSandboxGeneration(
    input: CommonCleanupInput & { sandbox: ExtensionSandboxHost },
): Promise<void> {
    const failures = await runCleanupSteps([
        () => input.sandbox.dispose(),
        ...commonSteps(input, true),
    ]);
    throwFailures(failures, "Extension sandbox generation cleanup failed.");
}

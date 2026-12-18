import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { ConfigEditorCoordinator } from "../../../../src/config/editor/index.ts";
import { ConfigEngine } from "../../../../src/config/engine/index.ts";
import type { ConfigEngineOptions } from "../../../../src/config/engine/Api.ts";
import { HttpEndpointPreflight } from "../../../../src/config/engine/Http.ts";
import { ObjectRegistry } from "../../../../src/object/Public.ts";
import { InstanceRegistry } from "../../../../src/instance/Registry.ts";
import {
    InstanceEditorCoordinator as ProductionInstanceEditorCoordinator,
    type InstanceEditorCoordinatorOptions,
} from "../../../../src/instance/editor/index.ts";
import type { Instance } from "@portable-devshell/core/instance";
import {
    createDefaultControlConfig,
    normalizeConfigInstanceDraft,
    type ControlConfig,
} from "@portable-devshell/shared";
import { buildTestInstanceRegistry, testRuntimeHooks } from "../../../support/InstanceRuntime.ts";
import { createTestTempDirectory } from "../../../../../../test/TestTempDirectory.ts";

export async function withTempDir<T>(prefix: string, fn: (dir: string) => Promise<T>): Promise<T> {
    const dir = await createTestTempDirectory(prefix);
    try {
        return await fn(dir);
    } finally {
        await rm(dir, { force: true, recursive: true });
    }
}

export async function writeTomlFile(filePath: string, source: string): Promise<void> {
    await mkdir(dirname(filePath), { recursive: true });
    await writeFile(filePath, source, "utf8");
}

export function createConfig(mutate?: (config: ControlConfig) => void): ControlConfig {
    const config = createDefaultControlConfig();
    config.mcp.enabled = true;
    config.instances = [
        normalizeConfigInstanceDraft({
            mcp: { enabled: true },
            name: "demo-local",
            provider: "local",
            security: { mode: "disabled" },
        }),
    ];
    mutate?.(config);
    return config;
}

export function createMockMcpPort() {
    const registered: Array<{ auth: unknown; instance: string }> = [];
    const retiredMcpApps: string[] = [];
    const unregistered: string[] = [];
    const port = {
        registerInstance(instance: string, auth: unknown) {
            registered.push({ auth, instance });
        },
        async retireMcpApp(instanceName: string) {
            retiredMcpApps.push(instanceName);
        },
        unregisterInstance(instanceName: string) {
            unregistered.push(instanceName);
        },
    };
    return { port, registered, retiredMcpApps, unregistered };
}

export async function captureWarnings(operation: () => Promise<unknown>): Promise<unknown[]> {
    const warnings: unknown[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => {
        warnings.push(args.length <= 1 ? args[0] : args.map(String).join(" "));
    };
    try {
        await operation();
    } finally {
        console.warn = originalWarn;
    }
    return warnings;
}

export class TestInstanceEditorCoordinator extends ProductionInstanceEditorCoordinator {
    readonly objectRegistry: ObjectRegistry;
    constructor(
        options: Pick<InstanceEditorCoordinatorOptions, "engine" | "instanceRegistry"> &
            Partial<InstanceEditorCoordinatorOptions> & { cleanupDebtFile?: string },
    ) {
        const { cleanupDebtFile, ...rest } = options;
        const objectRegistry =
            rest.objectRegistry ??
            (cleanupDebtFile
                ? new ObjectRegistry(join(dirname(cleanupDebtFile), "control.sqlite3"))
                : new ObjectRegistry());
        super({ ...testRuntimeHooks(), objectRegistry, ...rest });
        this.objectRegistry = objectRegistry;
    }
}

export type EditorHarnessOptions = Partial<
    Pick<
        ConfigEngineOptions,
        "configStore" | "onConfigChange" | "runtimeApply" | "runtimePreflight"
    > &
        Pick<
            InstanceEditorCoordinatorOptions,
            | "createRuntimeInstance"
            | "detachContextInstance"
            | "mcp"
            | "reconcileContextInstanceCleanup"
        > & { cleanupDebtFile?: string }
> & {
    config?: ControlConfig;
    instances?: Instance[];
    mutateConfig?: (config: ControlConfig) => void;
    noopPreflight?: boolean;
    onWrite?: (nextConfig: ControlConfig) => Promise<void> | void;
};

export function createEditorHarness(options: EditorHarnessOptions = {}) {
    let config = options.config ?? createConfig(options.mutateConfig);
    const writes: ControlConfig[] = [];
    const registry =
        options.instances !== undefined
            ? new InstanceRegistry(options.instances)
            : buildTestInstanceRegistry(config);
    const engine = new ConfigEngine({
        configStore: options.configStore ?? {
            async write(nextConfig: ControlConfig) {
                await options.onWrite?.(nextConfig);
                writes.push(nextConfig);
                config = nextConfig;
            },
        },
        getConfig: () => config,
        runtimePreflight:
            options.runtimePreflight ??
            (options.noopPreflight ? { async assertAvailable() {} } : new HttpEndpointPreflight()),
        setConfig: (nextConfig) => {
            config = nextConfig;
        },
        ...(options.onConfigChange ? { onConfigChange: options.onConfigChange } : {}),
        ...(options.runtimeApply ? { runtimeApply: options.runtimeApply } : {}),
    });
    const instances = new TestInstanceEditorCoordinator({
        engine,
        instanceRegistry: registry,
        ...(options.cleanupDebtFile !== undefined
            ? { cleanupDebtFile: options.cleanupDebtFile }
            : {}),
        ...(options.createRuntimeInstance
            ? { createRuntimeInstance: options.createRuntimeInstance }
            : {}),
        ...(options.detachContextInstance
            ? { detachContextInstance: options.detachContextInstance }
            : {}),
        ...(options.mcp ? { mcp: options.mcp } : {}),
        ...(options.reconcileContextInstanceCleanup
            ? { reconcileContextInstanceCleanup: options.reconcileContextInstanceCleanup }
            : {}),
    });
    const editor = new ConfigEditorCoordinator({ engine, instances });
    return {
        get config() {
            return config;
        },
        set config(next: ControlConfig) {
            config = next;
        },
        editor,
        engine,
        instances,
        registry,
        writes,
    };
}

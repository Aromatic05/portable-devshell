import assert from "node:assert/strict";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { pathToFileURL } from "node:url";

import {
    EXTENSION_API_VERSION,
    EXTENSION_MANIFEST_SCHEMA_VERSION,
    type ExtensionJsonValue,
    type ExtensionLogger,
    type ExtensionManifest,
} from "@portable-devshell/extension";
import {
    compileCapabilityObjectDescriptor,
    objects as capabilityObjects,
    type CanonicalCapabilityObjectDescriptor,
    type CapabilityObjectSpec,
} from "@portable-devshell/extension/capability";
import type {
    CodeObjectBinding,
    CodeObjectInvocationContext,
} from "@portable-devshell/extension/code";
import { createCapabilityObjectSandboxBinding } from "../../../../../src/extension/api/point/capability/index.ts";
import {
    ExtensionSandboxHost,
    type ExtensionSandboxHostOptions,
} from "../../../../../src/extension/sandbox/bridge/index.ts";
import type { ExtensionSandboxRegistrationDescriptor } from "../../../../../src/extension/sandbox/bridge/Protocol.ts";
import {
    cloneExtensionRegistry,
    type ExtensionRegistryPort,
    type ExtensionRegistrySnapshot,
} from "../../../../../src/extension/state/Model.ts";
import { createTestTempDirectory } from "../../../../../../../test/TestTempDirectory.ts";

export const noopLogger: ExtensionLogger = { debug() {}, error() {}, info() {}, warn() {} };

export const unusedSandboxMocks = {
    artifacts: {} as ExtensionSandboxHostOptions["artifacts"],
    assets: {} as ExtensionSandboxHostOptions["assets"],
    contextObserve: {} as ExtensionSandboxHostOptions["contextObserve"],
    instanceEventPublish: {} as ExtensionSandboxHostOptions["instanceEventPublish"],
    instanceManage: {} as ExtensionSandboxHostOptions["instanceManage"],
    instanceObserve: {} as ExtensionSandboxHostOptions["instanceObserve"],
    processes: {} as ExtensionSandboxHostOptions["processes"],
    toolCallHistory: {} as ExtensionSandboxHostOptions["toolCallHistory"],
    workerDelegate: {} as ExtensionSandboxHostOptions["workerDelegate"],
    workerExecute: {} as ExtensionSandboxHostOptions["workerExecute"],
    workerProcesses: {
        start: async () => {
            throw new Error("Unexpected Worker process.");
        },
    } as ExtensionSandboxHostOptions["workerProcesses"],
};

export type TestSandboxOptions = Partial<
    Omit<ExtensionSandboxHostOptions, "codeDirectory" | "context" | "entryUrl">
> & {
    extensionId?: string;
    generation?: string;
    version?: string;
};

export function createTestSandboxHost(
    codeDirectory: string,
    entryPath: string,
    options: TestSandboxOptions = {},
): ExtensionSandboxHost {
    const { extensionId = "example", generation = "g1", version = "1.0.0", ...rest } = options;
    const root = join(codeDirectory, "..", "runtime");
    return new ExtensionSandboxHost({
        ...unusedSandboxMocks,
        capabilities: [],
        codeDirectory,
        context: {
            config: options.config !== undefined,
            generation,
            id: extensionId,
            version,
            paths: {
                codeDirectory,
                dataDirectory: join(root, "data"),
                runtimeDirectory: join(root, "run"),
                stateDirectory: join(root, "state"),
            },
        },
        entryUrl: pathToFileURL(entryPath).href,
        logger: noopLogger,
        ...rest,
    });
}

export async function setupTestSandbox(
    t: TestContext,
    name: string,
    source: string,
    options: TestSandboxOptions = {},
) {
    const root = await createTestTempDirectory(name),
        codeDirectory = join(root, "code");
    await mkdir(codeDirectory, { recursive: true });
    const entryPath = join(codeDirectory, "extension.mjs");
    await writeFile(entryPath, source, "utf8");
    const sandbox = createTestSandboxHost(codeDirectory, entryPath, options);
    t.after(async () => {
        await sandbox.dispose().catch(() => undefined);
        await rm(root, { force: true, recursive: true });
    });
    return { codeDirectory, root, sandbox };
}

export async function writeExtensionGen(
    dir: string,
    manifest: Record<string, unknown>,
    source: string,
    entry = "extension.mjs",
): Promise<string> {
    await mkdir(dir, { recursive: true });
    await writeFile(
        join(dir, "devshell-extension.json"),
        `${JSON.stringify(manifest, null, 2)}\n`,
        "utf8",
    );
    await writeFile(join(dir, entry), source, "utf8");
    return dir;
}

export const capDecl = (
    id: string,
    overrides: Partial<CapabilityObjectSpec> = {},
): CanonicalCapabilityObjectDescriptor =>
    compileCapabilityObjectDescriptor({
        id,
        methods: [{ name: "run", summary: `Run ${id}.` }],
        scopeLevel: "control",
        summary: `${id} capability.`,
        ...overrides,
    });

export const capManifest = (
    id: string,
    generation = "1.0.0",
    overrides: Partial<ExtensionManifest> = {},
): ExtensionManifest => ({
    activation: "lazy",
    apiVersion: EXTENSION_API_VERSION,
    capabilities: [],
    entry: "extension.mjs",
    extensions: { [capabilityObjects.id]: [capDecl(id)] },
    hostDependencies: {},
    id,
    name: id,
    schemaVersion: EXTENSION_MANIFEST_SCHEMA_VERSION,
    version: generation,
    ...overrides,
});

export const sandboxPointCtx = (
    id: string,
    extensionId = "example",
    codeDirectory = "/sandbox-test",
) => Object.freeze({ codeDirectory, extensionId, id });

export async function sandboxReg(
    sandbox: ExtensionSandboxHost,
    pointId: string,
    id: string,
): Promise<ExtensionSandboxRegistrationDescriptor> {
    const reg = (await sandbox.start()).registrations.find(
        (c) => c.pointId === pointId && c.id === id,
    );
    assert.ok(reg, `Missing sandbox registration ${pointId}/${id}.`);
    return reg;
}

export async function capBinding(
    sandbox: ExtensionSandboxHost,
    id = "test",
    extensionId = "example",
): Promise<CodeObjectBinding> {
    return createCapabilityObjectSandboxBinding(
        (await sandboxReg(sandbox, capabilityObjects.id, id)).descriptor,
        sandboxPointCtx(id, extensionId),
        sandbox,
    );
}

export const capCtx = (
    overrides: Partial<CodeObjectInvocationContext> = {},
): CodeObjectInvocationContext => ({
    audience: "native",
    localOwner: true,
    parentCallId: "parent-1",
    requestId: "req-1",
    signal: new AbortController().signal,
    ...overrides,
});

export const invokeCap = async <T = ExtensionJsonValue>(
    sandbox: ExtensionSandboxHost,
    method: string,
    input: ExtensionJsonValue = {},
    ctx: Partial<CodeObjectInvocationContext> = {},
    id = "test",
): Promise<T> => (await (await capBinding(sandbox, id)).invoke(method, input, capCtx(ctx))) as T;

export function deferred<T = void>() {
    let resolve!: (v: T | PromiseLike<T>) => void, reject!: (e: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, reject, resolve };
}

export async function waitFor(
    predicate: () => boolean | Promise<boolean>,
    timeoutMs = 1_000,
): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (await predicate()) return;
        await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error("Timed out waiting for test condition.");
}

export class MemoryExtensionRegistry implements ExtensionRegistryPort {
    beforeWrite?: (snapshot: ExtensionRegistrySnapshot) => Promise<void> | void;
    value: ExtensionRegistrySnapshot;
    constructor(value: ExtensionRegistrySnapshot) {
        this.value = cloneExtensionRegistry(value);
    }
    async read(): Promise<ExtensionRegistrySnapshot> {
        return cloneExtensionRegistry(this.value);
    }
    async write(snapshot: ExtensionRegistrySnapshot): Promise<void> {
        await this.beforeWrite?.(snapshot);
        this.value = cloneExtensionRegistry(snapshot);
    }
}

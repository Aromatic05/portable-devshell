import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdtemp, readFile, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

import {
    controlErrorCodes,
    createRemoteError,
    findOfficialExtensionById,
    officialExtensionBundleAssetUrl,
    officialExtensionRuntimeAssetUrl,
    resolveOfficialReleaseTarget,
    type ExtensionCatalogInstallResult,
    type ExtensionCatalogRuntimeInstallResult,
    type JsonValue,
    type OfficialExtensionCatalogEntry,
    type OfficialReleaseUrlOptions,
} from "@portable-devshell/shared";

import type { CliCommandPort, ExtensionControlPort } from "../Api.js";
import type { InstanceRegistry } from "../../instance/Api.js";

export interface ControlCatalogInstallOptions {
    readonly cliCommands?: CliCommandPort;
    readonly env?: NodeJS.ProcessEnv;
    readonly extensionId: string;
    readonly fetchImpl?: typeof fetch;
    readonly hostVersion?: string;
    readonly instance?: string;
    readonly instances?: InstanceRegistry;
    readonly noRuntime?: boolean;
    readonly port: ExtensionControlPort;
    readonly requestId?: string;
    readonly signal?: AbortSignal;
    readonly version?: string;
}

export async function installOfficialExtensionInControl(
    options: ControlCatalogInstallOptions,
): Promise<ExtensionCatalogInstallResult> {
    options.signal?.throwIfAborted();
    const entry = findOfficialExtensionById(options.extensionId);
    if (entry === undefined) {
        throw createRemoteError({
            code: controlErrorCodes.extensionInvalid,
            message: `Unknown official catalog extension: ${options.extensionId}.`,
            retryable: false,
        });
    }

    const env = options.env ?? process.env;
    const baseUrl = env.PORTABLE_DEVSHELL_RELEASE_BASE_URL?.trim();
    const repository = env.PORTABLE_DEVSHELL_RELEASE_REPOSITORY?.trim();
    const resolvedVersion =
        options.version?.trim() ||
        env.PORTABLE_DEVSHELL_VERSION?.trim() ||
        options.hostVersion?.trim() ||
        (await detectHostApplicationVersion()) ||
        "latest";
    const releaseOptions: OfficialReleaseUrlOptions = {
        ...(baseUrl ? { baseUrl } : {}),
        ...(repository ? { repository } : {}),
        version: resolvedVersion,
    };

    const stagingRoot = await mkdtemp(
        join(tmpdir(), `devshell-control-catalog-${entry.id}-`),
    );
    try {
        options.signal?.throwIfAborted();
        const bundleSpec = officialExtensionBundleAssetUrl(entry, releaseOptions);
        const bundlePath = join(stagingRoot, bundleSpec.assetName);
        await downloadVerifiedAsset({
            assetName: bundleSpec.assetName,
            checksumUrl: bundleSpec.checksumUrl,
            destinationPath: bundlePath,
            fetchImpl: options.fetchImpl,
            signal: options.signal,
            url: bundleSpec.url,
        });

        options.signal?.throwIfAborted();
        const record = await options.port.install(bundlePath, {
            expectedExtensionId: entry.id,
        });
        if (record.id !== entry.id) {
            throw createRemoteError({
                code: controlErrorCodes.extensionInvalid,
                message: `Extension bundle installed "${record.id}" instead of expected official extension "${entry.id}".`,
                retryable: false,
            });
        }

        const retryHint = buildOfficialRetryHint(entry.id, {
            instance: options.instance,
            version: options.version,
        });

        if (entry.runtime.kind === "none" || options.noRuntime === true) {
            return { extension: record, version: resolvedVersion };
        }

        if (entry.runtime.kind === "on-demand") {
            return {
                extension: record,
                runtimeInstall: {
                    hint: `Run "${entry.runtime.prepareCommand}" to download Playwright + Chromium on demand.`,
                    status: "on-demand",
                },
                version: resolvedVersion,
            };
        }

        if (!record.enabled) {
            return {
                extension: record,
                runtimeInstall: {
                    hint: retryHint,
                    reason: "Extension is disabled.",
                    status: "skipped",
                },
                version: resolvedVersion,
            };
        }

        if (options.cliCommands === undefined) {
            return {
                extension: record,
                runtimeInstall: {
                    hint: retryHint,
                    reason: "Control CLI command bridge is unavailable for runtime installation.",
                    status: "skipped",
                },
                version: resolvedVersion,
            };
        }

        const runtimeInstall = await installReleaseRuntime({
            cliCommands: options.cliCommands,
            entry,
            fetchImpl: options.fetchImpl,
            instance: options.instance,
            instances: options.instances,
            releaseOptions,
            requestId: options.requestId,
            retryHint,
            signal: options.signal,
            stagingRoot,
        });

        return {
            extension: record,
            runtimeInstall,
            version: resolvedVersion,
        };
    } finally {
        await rm(stagingRoot, { force: true, recursive: true }).catch(
            () => undefined,
        );
    }
}

export function buildOfficialRetryHint(
    extensionId: string,
    options: { readonly instance?: string; readonly version?: string } = {},
): string {
    const parts = ["devshell", "extension", "install", extensionId];
    if (options.version?.trim()) {
        parts.push("--version", options.version.trim());
    }
    if (options.instance?.trim()) {
        parts.push("--instance", options.instance.trim());
    }
    return `Run "${parts.join(" ")}" once the target instance is ready.`;
}

async function installReleaseRuntime(input: {
    readonly cliCommands: CliCommandPort;
    readonly entry: OfficialExtensionCatalogEntry;
    readonly fetchImpl?: typeof fetch;
    readonly instance?: string;
    readonly instances?: InstanceRegistry;
    readonly releaseOptions: OfficialReleaseUrlOptions;
    readonly requestId?: string;
    readonly retryHint: string;
    readonly signal?: AbortSignal;
    readonly stagingRoot: string;
}): Promise<ExtensionCatalogRuntimeInstallResult> {
    input.signal?.throwIfAborted();
    const target = resolveOfficialReleaseTarget();
    if (target === undefined) {
        return {
            hint: input.retryHint,
            ...(input.instance === undefined ? {} : { instance: input.instance }),
            reason: `No prebuilt ${input.entry.id} runtime is published for ${process.platform}-${process.arch}.`,
            status: "skipped",
        };
    }
    const runtimeSpec = officialExtensionRuntimeAssetUrl(
        input.entry,
        target,
        input.releaseOptions,
    );
    if (runtimeSpec === undefined) {
        return {
            hint: input.retryHint,
            ...(input.instance === undefined ? {} : { instance: input.instance }),
            reason: `No prebuilt ${input.entry.id} runtime asset exists for target ${target}.`,
            status: "skipped",
        };
    }

    const runtimePath = join(input.stagingRoot, runtimeSpec.assetName);
    try {
        await downloadVerifiedAsset({
            assetName: runtimeSpec.assetName,
            checksumUrl: runtimeSpec.checksumUrl,
            destinationPath: runtimePath,
            fetchImpl: input.fetchImpl,
            signal: input.signal,
            url: runtimeSpec.url,
        });
    } catch (error) {
        if (input.signal?.aborted === true) throw error;
        return {
            hint: input.retryHint,
            ...(input.instance === undefined ? {} : { instance: input.instance }),
            reason: error instanceof Error ? error.message : String(error),
            status: "skipped",
        };
    }

    input.signal?.throwIfAborted();
    const instanceInfo = resolveDefaultControlInstance(
        input.instance,
        input.instances,
    );
    const effectiveInstance = input.instance ?? instanceInfo.defaultInstance;
    const argv =
        effectiveInstance !== undefined
            ? ["runtime", "install", effectiveInstance, runtimePath]
            : ["runtime", "install", runtimePath];
    try {
        const result = await input.cliCommands.command(input.entry.id, argv, {
            ...(instanceInfo.availableInstances.length === 0
                ? {}
                : { availableInstances: instanceInfo.availableInstances }),
            ...(effectiveInstance === undefined
                ? {}
                : { defaultInstance: effectiveInstance }),
            localOwner: true,
            requestId: input.requestId ?? "catalog-runtime-install",
            signal: input.signal ?? new AbortController().signal,
            workingDirectory: input.stagingRoot,
        });
        return {
            ...(effectiveInstance === undefined
                ? {}
                : { instance: effectiveInstance }),
            result:
                result.kind === "json"
                    ? ((result.value ?? null) as JsonValue)
                    : (result.text ?? ""),
            status: "installed",
        };
    } catch (error) {
        if (input.signal?.aborted === true) throw error;
        return {
            hint: input.retryHint,
            ...(effectiveInstance === undefined
                ? {}
                : { instance: effectiveInstance }),
            reason: error instanceof Error ? error.message : String(error),
            status: "skipped",
        };
    }
}

function resolveDefaultControlInstance(
    explicitInstance: string | undefined,
    instances?: InstanceRegistry,
): {
    availableInstances: readonly string[];
    defaultInstance?: string;
} {
    if (instances === undefined) {
        return {
            availableInstances: [],
            ...(explicitInstance === undefined
                ? {}
                : { defaultInstance: explicitInstance }),
        };
    }
    const enabled = instances.list().filter((entry) => entry.config.enabled);
    const availableInstances = enabled.map((entry) => entry.config.name);
    if (explicitInstance !== undefined) {
        return { availableInstances, defaultInstance: explicitInstance };
    }
    if (enabled.length === 1) {
        return { availableInstances, defaultInstance: enabled[0]!.config.name };
    }
    const locals = enabled.filter((entry) => entry.config.provider === "local");
    if (locals.length === 1) {
        return { availableInstances, defaultInstance: locals[0]!.config.name };
    }
    return { availableInstances };
}

async function downloadVerifiedAsset(input: {
    readonly assetName: string;
    readonly checksumUrl: string;
    readonly destinationPath: string;
    readonly fetchImpl?: typeof fetch;
    readonly signal?: AbortSignal;
    readonly url: string;
}): Promise<void> {
    input.signal?.throwIfAborted();
    const fetchImpl = input.fetchImpl ?? fetch;
    const checksumResponse = await fetchImpl(input.checksumUrl, {
        headers: { "User-Agent": "portable-devshell-control" },
        redirect: "follow",
        signal: input.signal,
    });
    input.signal?.throwIfAborted();
    if (!checksumResponse.ok) {
        throw createRemoteError({
            code: controlErrorCodes.extensionFailed,
            message: `Failed to download checksum ${input.assetName}.sha256 (HTTP ${checksumResponse.status}).`,
            retryable: true,
        });
    }
    const expected = (await checksumResponse.text())
        .trim()
        .split(/\s+/u)[0]
        ?.toLowerCase();
    input.signal?.throwIfAborted();
    if (expected === undefined || !/^[0-9a-f]{64}$/u.test(expected)) {
        throw createRemoteError({
            code: controlErrorCodes.extensionInvalid,
            message: `Invalid SHA-256 checksum document for ${input.assetName}.`,
            retryable: false,
        });
    }

    const assetResponse = await fetchImpl(input.url, {
        headers: { "User-Agent": "portable-devshell-control" },
        redirect: "follow",
        signal: input.signal,
    });
    input.signal?.throwIfAborted();
    if (!assetResponse.ok || assetResponse.body === null) {
        throw createRemoteError({
            code: controlErrorCodes.extensionFailed,
            message: `Failed to download ${input.assetName} (HTTP ${assetResponse.status}).`,
            retryable: true,
        });
    }

    const partPath = `${input.destinationPath}.part`;
    const hash = createHash("sha256");
    try {
        const bodyStream = Readable.fromWeb(
            assetResponse.body as unknown as import("node:stream/web").ReadableStream,
        );
        bodyStream.on("data", (chunk: Buffer | Uint8Array) => {
            hash.update(chunk);
        });
        await pipeline(
            bodyStream,
            createWriteStream(partPath, { flags: "w", mode: 0o600 }),
            ...(input.signal === undefined ? [] : [{ signal: input.signal }]),
        );
        input.signal?.throwIfAborted();
        const actual = hash.digest("hex");
        if (actual !== expected) {
            throw createRemoteError({
                code: controlErrorCodes.extensionInvalid,
                message: `SHA-256 checksum mismatch for ${input.assetName}.`,
                retryable: false,
            });
        }
        await rename(partPath, input.destinationPath);
    } catch (error) {
        await rm(partPath, { force: true }).catch(() => undefined);
        throw error;
    }
}

async function detectHostApplicationVersion(): Promise<string | undefined> {
    let current = dirname(fileURLToPath(import.meta.url));
    for (let depth = 0; depth < 8; depth += 1) {
        const candidate = join(current, "package.json");
        try {
            const parsed = JSON.parse(await readFile(candidate, "utf8")) as {
                name?: string;
                version?: string;
            };
            if (
                parsed.name === "portable-devshell" &&
                typeof parsed.version === "string" &&
                parsed.version.trim().length > 0 &&
                parsed.version !== "0.0.0"
            ) {
                return parsed.version.trim();
            }
        } catch {
            // Continue searching upward.
        }
        const parent = resolve(current, "..");
        if (parent === current) break;
        current = parent;
    }
    return undefined;
}

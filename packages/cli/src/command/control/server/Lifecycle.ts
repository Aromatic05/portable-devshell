import type { ControlInstanceLoadFailure } from "@portable-devshell/shared";

import { CliRenderError } from "../../../app/Failure.js";
import {
    negotiateCliControl,
    type CliClients,
} from "../../../transport/Client.js";
import type { CliDispatchContext } from "../../Dispatch.js";
import type { CliParsedCommand } from "../../Parse.js";

const DEFAULT_INSTANCE_START_TIMEOUT_MS = 30_000;

export interface CliRenderedControlMemory {
    activeExtensions?: readonly string[];
    arrayBuffersBytes: number;
    externalBytes: number;
    heapSizeLimitBytes: number;
    heapTotalBytes: number;
    heapUsedBytes: number;
    mallocedMemoryBytes: number;
    rssBytes: number;
}

export interface CliControlInstanceStartFailure {
    instance: string;
    message: string;
}

export interface CliRenderedControlStatus {
    failedInstances?: readonly CliControlInstanceStartFailure[];
    instanceCount: number;
    instanceDiscoveryError?: string;
    instanceLoadFailures?: readonly ControlInstanceLoadFailure[];
    memory?: CliRenderedControlMemory;
    pid?: number;
    running: boolean;
    runtimeStale?: boolean;
    sandboxEnabled?: boolean;
    startedInstances?: readonly string[];
}

function formatMiB(bytes: number): string {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

export function renderControlStatus(status: CliRenderedControlStatus): string {
    if (!status.running) {
        return "control: stopped\n";
    }

    const lines = ["control: running"];

    if (status.pid !== undefined) {
        lines.push(`pid: ${status.pid}`);
    }

    lines.push(`instances: ${status.instanceCount}`);
    if (
        status.startedInstances !== undefined &&
        status.startedInstances.length > 0
    ) {
        lines.push(`instances.started: ${status.startedInstances.join(", ")}`);
    }
    if (
        status.failedInstances !== undefined &&
        status.failedInstances.length > 0
    ) {
        lines.push(
            `instances.failed: ${status.failedInstances
                .map((entry) => `${entry.instance} (${entry.message})`)
                .join("; ")}`,
        );
    } else if (
        status.instanceLoadFailures !== undefined &&
        status.instanceLoadFailures.length > 0
    ) {
        lines.push(
            `instances.loadFailures: ${status.instanceLoadFailures
                .map((entry) => `${entry.instance} (${entry.message})`)
                .join("; ")}`,
        );
    }
    if (status.instanceDiscoveryError !== undefined) {
        lines.push(`instances.discoveryError: ${status.instanceDiscoveryError}`);
    }
    if (status.sandboxEnabled === false) {
        lines.push("sandbox: disabled");
    }
    if (status.runtimeStale === true) {
        lines.push("runtime: stale (run `devshell restart`)");
    }
    if (status.memory !== undefined) {
        const mem = status.memory;
        lines.push(`memory.rss: ${formatMiB(mem.rssBytes)}`);
        lines.push(
            `memory.heap: ${formatMiB(mem.heapUsedBytes)} / ${formatMiB(mem.heapTotalBytes)} (limit ${formatMiB(mem.heapSizeLimitBytes)})`,
        );
        lines.push(
            `memory.external: ${formatMiB(mem.externalBytes)} (arrayBuffers ${formatMiB(mem.arrayBuffersBytes)})`,
        );
        if (mem.activeExtensions !== undefined) {
            lines.push(
                `extensions.active: ${mem.activeExtensions.length === 0 ? "none" : mem.activeExtensions.join(", ")}`,
            );
        }
    }
    return `${lines.join("\n")}\n`;
}

export function renderControlLogs(logs: string): string {
    return logs.endsWith("\n") || logs.length === 0 ? logs : `${logs}\n`;
}

export interface CliLifecycleManagerLike {
    logs(): Promise<string>;
    start(options?: { noSandbox?: boolean }): Promise<CliRenderedControlStatus>;
    status(options?: { includeMemory?: boolean }): Promise<CliRenderedControlStatus>;
    stop(): Promise<CliRenderedControlStatus>;
}

export async function executeControlLifecycle(
    command: CliParsedCommand,
    context: CliDispatchContext,
): Promise<boolean> {
    switch (command.kind) {
        case "control.start": {
            const lifecycle = await context.lifecycle();
            const status = await lifecycle.start(
                command.noSandbox === true ? { noSandbox: true } : undefined,
            );
            const finalStatus =
                command.noInstances === true || !status.running
                    ? surfaceLoadFailures(status, context)
                    : await autoStartLocalInstances(status, context);
            context.writeValue(finalStatus, renderControlStatus(finalStatus));
            return true;
        }
        case "control.stop": {
            const status = await (await context.lifecycle()).stop();
            context.writeValue(status, renderControlStatus(status));
            return true;
        }
        case "control.status": {
            const lifecycle = await context.lifecycle();
            const status = await lifecycle.status(
                command.memory === true ? { includeMemory: true } : undefined,
            );
            context.writeValue(status, renderControlStatus(status));
            return true;
        }
        case "control.logs": {
            const logs = await (await context.lifecycle()).logs();
            context.writeValue(logs, renderControlLogs(logs));
            return true;
        }
        case "control.restart": {
            const lifecycle = await context.lifecycle();
            const clients = resolveLifecycleClients(context);
            const current = await lifecycle.status();
            if (current.running) {
                try {
                    await negotiateLifecycle(clients, context);
                } catch (error) {
                    if (
                        !(error instanceof CliRenderError) ||
                        error.code !== "control.protocolVersionMismatch"
                    )
                        throw error;
                    throw new CliRenderError(
                        error.code,
                        `${error.message}\nRestart cannot safely discover which Instances to restore with this Control version.\nUse the CLI version matching the running Control to inspect Instances and finish active work. When ready, run devshell stop, then devshell start --no-instances with the new CLI, and devshell instance start <name> for each local Instance you want to resume. Manual stop interrupts running Instances. No services were stopped by this restart attempt.`,
                    );
                }
            }
            // Query each enabled Instance's live runtime snapshot so we only
            // restore Instances that were actively running before restart.
            const restore = current.running
                ? (
                      await Promise.all(
                          (await clients.instance.listInstances())
                              .filter((entry) => entry.enabled)
                              .map(async (entry) => ({
                                  name: entry.name,
                                  snapshot: (
                                      await clients
                                          .runtime(entry.name)
                                          .snapshot()
                                  ).snapshot,
                              })),
                      )
                  ).filter(
                      ({ snapshot }) =>
                          snapshot.reverse === undefined &&
                          (snapshot.daemonState === "running" ||
                              snapshot.daemonState === "starting"),
                  )
                : [];
            await lifecycle.stop();
            const status = await lifecycle.start(
                command.noSandbox === true ? { noSandbox: true } : undefined,
            );
            const withLoadFailures = surfaceLoadFailures(status, context);
            if (restore.length === 0 || !status.running) {
                context.writeValue(
                    withLoadFailures,
                    renderControlStatus(withLoadFailures),
                );
                return true;
            }
            await clients.reconnect?.();
            await negotiateLifecycle(clients, context, true);
            const batch = await startInstancesBatch(
                restore.map((entry) => entry.name),
                clients,
                context,
                { label: "instance", skipReady: false },
            );
            const finalStatus = mergeBatchResults(withLoadFailures, batch);
            context.writeValue(finalStatus, renderControlStatus(finalStatus));
            return true;
        }
        default:
            return false;
    }
}

function surfaceLoadFailures(
    status: CliRenderedControlStatus,
    context: CliDispatchContext,
): CliRenderedControlStatus {
    const loadFailures = status.instanceLoadFailures ?? [];
    if (loadFailures.length === 0) {
        return status;
    }
    for (const failure of loadFailures) {
        context.stderr?.write(
            `warning: failed to load instance config ${failure.instance}: ${failure.message}\n`,
        );
    }
    return {
        ...status,
        failedInstances: [
            ...(status.failedInstances ?? []),
            ...loadFailures.map((failure) => ({
                instance: failure.instance,
                message: failure.message,
            })),
        ],
    };
}

async function autoStartLocalInstances(
    status: CliRenderedControlStatus,
    context: CliDispatchContext,
): Promise<CliRenderedControlStatus> {
    const withLoadFailures = surfaceLoadFailures(status, context);
    const clients = resolveLifecycleClients(context);
    if (status.instanceCount === 0 || clients === undefined) {
        return withLoadFailures;
    }

    let localInstanceNames: string[];
    try {
        await clients.reconnect?.();
        await negotiateLifecycle(clients, context, true);
        const entries = await clients.instance.listInstances();
        const enabledEntries = entries.filter((entry) => entry.enabled);
        const missingProvider = enabledEntries.find(
            (entry) => entry.provider === undefined,
        );
        if (missingProvider !== undefined) {
            const message =
                "Control instance list did not report instance provider metadata; upgrade Control or pass --no-instances.";
            context.stderr?.write(
                `warning: could not auto-start local instances: ${message}\n`,
            );
            return {
                ...withLoadFailures,
                instanceDiscoveryError: message,
            };
        }
        localInstanceNames = enabledEntries
            .filter((entry) => entry.provider === "local")
            .map((entry) => entry.name)
            .sort((left, right) => left.localeCompare(right));
    } catch (error) {
        const message =
            error instanceof Error ? error.message : String(error);
        context.stderr?.write(
            `warning: could not auto-start local instances: ${message}\n`,
        );
        return {
            ...withLoadFailures,
            instanceDiscoveryError: message,
        };
    }

    if (localInstanceNames.length === 0) {
        return withLoadFailures;
    }

    const batch = await startInstancesBatch(
        localInstanceNames,
        clients,
        context,
        {
            label: "local instance",
            skipReady: true,
        },
    );
    return mergeBatchResults(withLoadFailures, batch);
}

function resolveLifecycleClients(context: CliDispatchContext): CliClients {
    return context.lifecycleClients?.() ?? context.clients;
}

async function negotiateLifecycle(
    clients: CliClients,
    context: CliDispatchContext,
    force = false,
): Promise<void> {
    if (clients === context.clients) {
        if (force || !context.controlNegotiated) {
            await context.negotiate();
        }
        return;
    }
    await negotiateCliControl(clients);
}

interface BatchStartResult {
    readonly failedInstances: readonly CliControlInstanceStartFailure[];
    readonly startedInstances: readonly string[];
}

async function startInstancesBatch(
    names: readonly string[],
    clients: CliClients,
    context: CliDispatchContext,
    options: { readonly label: string; readonly skipReady: boolean },
): Promise<BatchStartResult> {
    const timeoutMs =
        context.instanceStartTimeoutMs ?? DEFAULT_INSTANCE_START_TIMEOUT_MS;
    const outcomes = await Promise.all(
        names.map(async (name) => {
            const controller = new AbortController();
            const timer = setTimeout(() => {
                controller.abort(
                    new Error(
                        `Instance start timed out after ${timeoutMs}ms.`,
                    ),
                );
            }, timeoutMs);
            timer.unref();
            try {
                const runtime = clients.runtime(name);
                if (options.skipReady) {
                    const { snapshot } = await runtime.snapshot(
                        controller.signal,
                    );
                    if (
                        snapshot.ready === true ||
                        snapshot.daemonState === "starting"
                    ) {
                        return { kind: "skipped" as const, name };
                    }
                }
                await runtime.start(undefined, { signal: controller.signal });
                return { kind: "started" as const, name };
            } catch (error) {
                const message =
                    error instanceof Error ? error.message : String(error);
                context.stderr?.write(
                    `warning: failed to start ${options.label} ${name}: ${message}\n`,
                );
                return { kind: "failed" as const, message, name };
            } finally {
                clearTimeout(timer);
            }
        }),
    );

    const startedInstances: string[] = [];
    const failedInstances: CliControlInstanceStartFailure[] = [];
    for (const outcome of outcomes) {
        if (outcome.kind === "started") {
            startedInstances.push(outcome.name);
        } else if (outcome.kind === "failed") {
            failedInstances.push({
                instance: outcome.name,
                message: outcome.message,
            });
        }
    }
    return { failedInstances, startedInstances };
}

function mergeBatchResults(
    status: CliRenderedControlStatus,
    batch: BatchStartResult,
): CliRenderedControlStatus {
    const startedInstances = [
        ...(status.startedInstances ?? []),
        ...batch.startedInstances,
    ];
    const failedInstances = [
        ...(status.failedInstances ?? []),
        ...batch.failedInstances,
    ];
    return {
        ...status,
        ...(startedInstances.length === 0 ? {} : { startedInstances }),
        ...(failedInstances.length === 0 ? {} : { failedInstances }),
    };
}

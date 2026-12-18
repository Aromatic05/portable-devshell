import { Errors } from "@portable-devshell/shared";
import type { ControlInstanceLoadFailure } from "@portable-devshell/shared";

import { CliRenderError } from "../../../app/Failure.js";
import { negotiateCliControl, type CliClients } from "../../../transport/Client.js";
import type { CliDispatchContext } from "../../Dispatch.js";
import type { CliParsedCommand } from "../../Parse.js";

const DEFAULT_INSTANCE_START_TIMEOUT_MS = 30_000;
const RESTART_MISMATCH_GUIDANCE =
    "Restart cannot safely discover which Instances to restore with this Control version.\nUse the CLI version matching the running Control to inspect Instances and finish active work. When ready, run devshell stop, then devshell start --no-instances with the new CLI, and devshell instance start <name> for each local Instance you want to resume. Manual stop interrupts running Instances. No services were stopped by this restart attempt.";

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

export interface CliLifecycleManagerLike {
    logs(): Promise<string>;
    start(options?: { noSandbox?: boolean }): Promise<CliRenderedControlStatus>;
    status(options?: { includeMemory?: boolean }): Promise<CliRenderedControlStatus>;
    stop(): Promise<CliRenderedControlStatus>;
}

const formatMiB = (bytes: number): string => `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
const formatFailures = (entries: readonly CliControlInstanceStartFailure[]): string =>
    entries.map((entry) => `${entry.instance} (${entry.message})`).join("; ");
export function renderControlStatus(status: CliRenderedControlStatus): string {
    if (!status.running) return "control: stopped\n";
    const lines = ["control: running"];
    if (status.pid !== undefined) lines.push(`pid: ${status.pid}`);
    lines.push(`instances: ${status.instanceCount}`);
    if (status.startedInstances?.length)
        lines.push(`instances.started: ${status.startedInstances.join(", ")}`);
    if (status.failedInstances?.length)
        lines.push(`instances.failed: ${formatFailures(status.failedInstances)}`);
    else if (status.instanceLoadFailures?.length)
        lines.push(`instances.loadFailures: ${formatFailures(status.instanceLoadFailures)}`);
    if (status.instanceDiscoveryError !== undefined)
        lines.push(`instances.discoveryError: ${status.instanceDiscoveryError}`);
    if (status.sandboxEnabled === false) lines.push("sandbox: disabled");
    if (status.runtimeStale === true) lines.push("runtime: stale (run `devshell restart`)");
    if (status.memory !== undefined) {
        const mem = status.memory;
        lines.push(
            `memory.rss: ${formatMiB(mem.rssBytes)}`,
            `memory.heap: ${formatMiB(mem.heapUsedBytes)} / ${formatMiB(mem.heapTotalBytes)} (limit ${formatMiB(mem.heapSizeLimitBytes)})`,
            `memory.external: ${formatMiB(mem.externalBytes)} (arrayBuffers ${formatMiB(mem.arrayBuffersBytes)})`,
        );
        if (mem.activeExtensions !== undefined)
            lines.push(
                `extensions.active: ${mem.activeExtensions.length === 0 ? "none" : mem.activeExtensions.join(", ")}`,
            );
    }
    return `${lines.join("\n")}\n`;
}

export const renderControlLogs = (logs: string): string =>
    logs.endsWith("\n") || logs.length === 0 ? logs : `${logs}\n`;

export async function executeControlLifecycle(
    command: CliParsedCommand,
    context: CliDispatchContext,
): Promise<boolean> {
    const writeStatus = (status: CliRenderedControlStatus): true => {
        context.writeValue(status, renderControlStatus(status));
        return true;
    };
    switch (command.kind) {
        case "control.start": {
            const status = await (
                await context.lifecycle()
            ).start(command.noSandbox ? { noSandbox: true } : undefined);
            return writeStatus(
                command.noInstances || !status.running
                    ? surfaceLoadFailures(status, context)
                    : await runPostStartBatch(status, context, { mode: "autoStart" }),
            );
        }
        case "control.stop":
            return writeStatus(await (await context.lifecycle()).stop());
        case "control.status":
            return writeStatus(
                await (
                    await context.lifecycle()
                ).status(command.memory ? { includeMemory: true } : undefined),
            );
        case "control.logs": {
            const logs = await (await context.lifecycle()).logs();
            context.writeValue(logs, renderControlLogs(logs));
            return true;
        }
        case "control.restart": {
            const lifecycle = await context.lifecycle();
            const clients = context.lifecycleClients?.() ?? context.clients;
            const restore = (await lifecycle.status()).running
                ? await collectRestartRestoreNames(clients, context)
                : [];
            await lifecycle.stop();
            const status = await lifecycle.start(
                command.noSandbox ? { noSandbox: true } : undefined,
            );
            return writeStatus(
                await runPostStartBatch(status, context, { mode: "restore", names: restore }),
            );
        }
        default:
            return false;
    }
}

async function collectRestartRestoreNames(
    clients: CliClients,
    context: CliDispatchContext,
): Promise<string[]> {
    try {
        await negotiateLifecycle(clients, context);
    } catch (error) {
        if (!(error instanceof CliRenderError) || error.code !== "control.protocolVersionMismatch")
            throw error;
        throw new CliRenderError(error.code, `${error.message}\n${RESTART_MISMATCH_GUIDANCE}`);
    }
    const enabled = (await clients.instance.listInstances()).filter((entry) => entry.enabled);
    const snapshots = await Promise.all(
        enabled.map(async (entry) => ({
            name: entry.name,
            snapshot: (await clients.runtime(entry.name).snapshot()).snapshot,
        })),
    );
    return snapshots
        .filter(
            ({ snapshot }) =>
                snapshot.reverse === undefined &&
                (snapshot.daemonState === "running" || snapshot.daemonState === "starting"),
        )
        .map(({ name }) => name);
}

function surfaceLoadFailures(
    status: CliRenderedControlStatus,
    context: CliDispatchContext,
): CliRenderedControlStatus {
    const loadFailures = status.instanceLoadFailures ?? [];
    if (loadFailures.length === 0) return status;
    for (const failure of loadFailures)
        context.stderr?.write(
            `warning: failed to load instance config ${failure.instance}: ${failure.message}\n`,
        );
    return {
        ...status,
        failedInstances: [
            ...(status.failedInstances ?? []),
            ...loadFailures.map(({ instance, message }) => ({ instance, message })),
        ],
    };
}

async function runPostStartBatch(
    status: CliRenderedControlStatus,
    context: CliDispatchContext,
    plan: { mode: "autoStart" } | { mode: "restore"; names: readonly string[] },
): Promise<CliRenderedControlStatus> {
    const base = surfaceLoadFailures(status, context);
    const clients = context.lifecycleClients?.() ?? context.clients;
    if (!status.running || clients === undefined) return base;
    if (plan.mode === "restore" ? plan.names.length === 0 : status.instanceCount === 0) return base;

    const reconnectAndNegotiate = async () => {
        await clients.reconnect?.();
        await negotiateLifecycle(clients, context, true);
    };
    let names: readonly string[];
    if (plan.mode === "restore") {
        await reconnectAndNegotiate();
        names = plan.names;
    } else {
        try {
            await reconnectAndNegotiate();
            const enabled = (await clients.instance.listInstances()).filter(
                (entry) => entry.enabled,
            );
            if (enabled.some((entry) => entry.provider === undefined))
                throw new Error(
                    "Control instance list did not report instance provider metadata; upgrade Control or pass --no-instances.",
                );
            names = enabled
                .filter((e) => e.provider === "local")
                .map((e) => e.name)
                .sort((a, b) => a.localeCompare(b));
        } catch (error) {
            const message = Errors.message(error);
            context.stderr?.write(`warning: could not auto-start local instances: ${message}\n`);
            return { ...base, instanceDiscoveryError: message };
        }
        if (names.length === 0) return base;
    }

    const batch = await startInstancesBatch(names, clients, context, plan.mode === "autoStart");
    const startedInstances = [...(base.startedInstances ?? []), ...batch.startedInstances];
    const failedInstances = [...(base.failedInstances ?? []), ...batch.failedInstances];
    return {
        ...base,
        ...(startedInstances.length ? { startedInstances } : {}),
        ...(failedInstances.length ? { failedInstances } : {}),
    };
}

async function negotiateLifecycle(
    clients: CliClients,
    context: CliDispatchContext,
    force = false,
): Promise<void> {
    if (clients !== context.clients) return await negotiateCliControl(clients);
    if (force || !context.controlNegotiated) await context.negotiate();
}

async function startInstancesBatch(
    names: readonly string[],
    clients: CliClients,
    context: CliDispatchContext,
    isAutoStart: boolean,
): Promise<{ failedInstances: CliControlInstanceStartFailure[]; startedInstances: string[] }> {
    const timeoutMs = context.instanceStartTimeoutMs ?? DEFAULT_INSTANCE_START_TIMEOUT_MS;
    const label = isAutoStart ? "local instance" : "instance";
    const outcomes = await Promise.all(
        names.map(
            async (
                name,
            ): Promise<{ failed?: CliControlInstanceStartFailure; started?: string }> => {
                const controller = new AbortController();
                const timer = setTimeout(
                    () =>
                        controller.abort(
                            new Error(`Instance start timed out after ${timeoutMs}ms.`),
                        ),
                    timeoutMs,
                );
                timer.unref();
                try {
                    const runtime = clients.runtime(name);
                    if (isAutoStart) {
                        const { snapshot } = await runtime.snapshot(controller.signal);
                        if (snapshot.ready === true || snapshot.daemonState === "starting")
                            return {};
                    }
                    await runtime.start(undefined, { signal: controller.signal });
                    return { started: name };
                } catch (error) {
                    const message = Errors.message(error);
                    context.stderr?.write(
                        `warning: failed to start ${label} ${name}: ${message}\n`,
                    );
                    return { failed: { instance: name, message } };
                } finally {
                    clearTimeout(timer);
                }
            },
        ),
    );
    return {
        failedInstances: outcomes.flatMap((o) => (o.failed ? [o.failed] : [])),
        startedInstances: outcomes.flatMap((o) => (o.started ? [o.started] : [])),
    };
}

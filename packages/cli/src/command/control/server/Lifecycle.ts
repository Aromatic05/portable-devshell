import { CliRenderError } from "../../../app/Failure.js";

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

export interface CliRenderedControlStatus {
    instanceCount: number;
    memory?: CliRenderedControlMemory;
    pid?: number;
    running: boolean;
    runtimeStale?: boolean;
    sandboxEnabled?: boolean;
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

import type { CliParsedCommand } from "../../Parse.js";
import type { CliDispatchContext } from "../../Dispatch.js";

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
            const status = await lifecycle.start(command.noSandbox === true ? { noSandbox: true } : undefined);
            context.writeValue(status, renderControlStatus(status));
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
            const current = await lifecycle.status();
            if (current.running && !context.controlNegotiated) {
                try {
                    await context.negotiate();
                } catch (error) {
                    if (!(error instanceof CliRenderError) || error.code !== "control.protocolVersionMismatch")
                        throw error;
                    throw new CliRenderError(error.code,
                        `${error.message}\nRestart cannot safely discover which Instances to restore with this Control version.\nUse the CLI version matching the running Control to inspect Instances and finish active work. When ready, run devshell stop, then devshell start with the new CLI, and devshell instance start <name> for each local Instance you want to resume. Manual stop interrupts running Instances. No services were stopped by this restart attempt.`);
                }
            }
            // Control lists configured Instances only; its snapshots are
            // inactive placeholders. Check each Instance's own live Process.
            const restore = current.running
                ? (await Promise.all((await context.clients.instance.listInstances())
                    .filter((entry) => entry.enabled)
                    .map(async (entry) => ({
                        name: entry.name,
                        snapshot: (await context.clients.runtime(entry.name).snapshot()).snapshot,
                    })))).filter(({ snapshot }) =>
                    snapshot.reverse === undefined &&
                    (snapshot.daemonState === "running" ||
                        snapshot.daemonState === "starting" ||
                        snapshot.daemonState === "stale"),
                )
                : [];
            await lifecycle.stop();
            const status = await lifecycle.start(command.noSandbox === true ? { noSandbox: true } : undefined);
            if (restore.length > 0) {
                await context.clients.reconnect?.();
                await context.negotiate();
            }
            for (const entry of restore)
                await context.clients.runtime(entry.name).start();
            context.writeValue(status, renderControlStatus(status));
            return true;
        }
        default:
            return false;
    }
}

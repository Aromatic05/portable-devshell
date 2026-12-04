import {
    type ControlConfig,
    type ControlInstanceConfig,
} from "@portable-devshell/shared";

export interface ConfigApplyChange {
    kind:
        | "instance.deleted"
        | "instance.disabled"
        | "instance.enabled"
        | "instance.updated"
        | "mcp.endpoint.updated"
        | "network.updated"
        | "web.updated";
    target: string;
}

export interface ConfigApplyResult {
    affectedInstances: string[];
    affectedMcpEndpoints: string[];
    affectedListeners: string[];
    appliedChanges: ConfigApplyChange[];
    reloadRequired: boolean;
    restartControlRequired: boolean;
}

export function buildApplyResult(
    previous: ControlConfig,
    next: ControlConfig,
    appliedChanges: ConfigApplyChange[],
    hotApplied = false,
): ConfigApplyResult {
    const affectedInstances = new Set<string>();
    const affectedMcpEndpoints = new Set<string>();
    const affectedListeners = new Set<string>();

    const previousInstances = new Map(
        previous.instances.map(
            (instance) => [instance.name, instance] as const,
        ),
    );
    const nextInstances = new Map(
        next.instances.map((instance) => [instance.name, instance] as const),
    );
    const instanceNames = new Set([
        ...previousInstances.keys(),
        ...nextInstances.keys(),
    ]);

    for (const instanceName of instanceNames) {
        const previousInstance = previousInstances.get(instanceName);
        const nextInstance = nextInstances.get(instanceName);

        if (
            stableStringify(previousInstance) === stableStringify(nextInstance)
        ) {
            continue;
        }

        affectedInstances.add(instanceName);
        if (hasMcpEndpointChange(previousInstance, nextInstance)) {
            affectedMcpEndpoints.add(
                nextInstance?.mcp.path ??
                    previousInstance?.mcp.path ??
                    `/${instanceName}/mcp`,
            );
        }
    }

    if (stableStringify(previous.mcp) !== stableStringify(next.mcp)) {
        affectedMcpEndpoints.add("mcp");
        affectedListeners.add(
            listenerId(previous.mcp.listenHost, previous.mcp.listenPort),
        );
        affectedListeners.add(
            listenerId(next.mcp.listenHost, next.mcp.listenPort),
        );
    }
    if (stableStringify(previous.web) !== stableStringify(next.web)) {
        affectedListeners.add(
            listenerId(previous.web.listenHost, previous.web.listenPort),
        );
        affectedListeners.add(
            listenerId(next.web.listenHost, next.web.listenPort),
        );
    }
    const networkChanged =
        stableStringify(previous.network) !== stableStringify(next.network);
    if (networkChanged) {
        if (
            previous.network?.listenHost !== undefined &&
            previous.network?.listenPort !== undefined
        ) {
            affectedListeners.add(
                listenerId(
                    previous.network.listenHost,
                    previous.network.listenPort,
                ),
            );
        }
        if (
            next.network?.listenHost !== undefined &&
            next.network?.listenPort !== undefined
        ) {
            affectedListeners.add(
                listenerId(next.network.listenHost, next.network.listenPort),
            );
        }
    }

    return {
        affectedInstances: [...affectedInstances].sort((left, right) =>
            left.localeCompare(right),
        ),
        affectedMcpEndpoints: [...affectedMcpEndpoints].sort((left, right) =>
            left.localeCompare(right),
        ),
        affectedListeners: [...affectedListeners].sort((left, right) =>
            left.localeCompare(right),
        ),
        appliedChanges,
        reloadRequired: affectedInstances.size > 0,
        restartControlRequired:
            !hotApplied &&
            (stableStringify(previous.mcp) !== stableStringify(next.mcp) ||
                stableStringify(previous.web) !== stableStringify(next.web) ||
                networkChanged),
    };
}

function listenerId(host: string, port: number): string {
    return `${host}:${port}`;
}

export function requiresWorkerRebuild(
    previous: ControlInstanceConfig,
    next: ControlInstanceConfig,
): boolean {
    return [
        previous.provider !== next.provider,
        stableStringify(previous.ssh) !== stableStringify(next.ssh),
        stableStringify(previous.container) !== stableStringify(next.container),
        previous.dockerBinary !== next.dockerBinary,
        previous.podmanBinary !== next.podmanBinary,
        stableStringify(previous.alerts) !== stableStringify(next.alerts),
        stableStringify(previous.env) !== stableStringify(next.env),
        previous.security.mode !== next.security.mode,
        stableStringify(previous.logs) !== stableStringify(next.logs),
        stableStringify(previous.tools) !== stableStringify(next.tools),
    ].some(Boolean);
}

function hasMcpEndpointChange(
    previousInstance: ControlInstanceConfig | undefined,
    nextInstance: ControlInstanceConfig | undefined,
): boolean {
    return (
        stableStringify(previousInstance?.mcp) !==
        stableStringify(nextInstance?.mcp)
    );
}

function stableStringify(value: unknown): string {
    return JSON.stringify(value);
}

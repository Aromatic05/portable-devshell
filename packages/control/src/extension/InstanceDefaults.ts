import type { ControlInstanceConfig } from "@portable-devshell/shared";

import type { InstanceRegistry } from "../instance/Api.js";

export interface InstanceDefaultCandidate {
    readonly createdAt?: string;
    readonly enabled: boolean;
    readonly live: boolean;
    readonly name: string;
    readonly provider: ControlInstanceConfig["provider"];
}

export interface ResolveInstanceDefaultsOptions {
    readonly configuredDefault?: string;
    readonly configuredInstances?: readonly ControlInstanceConfig[];
}

export interface ResolveDefaultLocalInstanceOptions extends ResolveInstanceDefaultsOptions {
    readonly explicitDefault?: string;
    readonly instances?: Pick<InstanceRegistry, "list">;
}

export interface DefaultLocalInstanceResolution {
    readonly defaultInstance?: string;
    /** Set when `control.defaultInstance` is configured but missing or disabled. */
    readonly invalidConfiguredDefault?: string;
}

export function isInstanceLive(instance: ReturnType<InstanceRegistry["list"]>[number]): boolean {
    const snapshot = instance.supervision?.snapshot?.();
    return (
        snapshot !== undefined && (snapshot.ready === true || snapshot.daemonState === "starting")
    );
}

export function resolveDefaultLocalInstance(
    options: ResolveDefaultLocalInstanceOptions,
): DefaultLocalInstanceResolution {
    const { defaultInstance, invalidConfiguredDefault } = resolveDefaultsCore(options, false);
    return {
        ...(defaultInstance === undefined ? {} : { defaultInstance }),
        ...(invalidConfiguredDefault === undefined ? {} : { invalidConfiguredDefault }),
    };
}

export function resolveInstanceDefaults(
    explicitDefault: string | undefined,
    instances: Pick<InstanceRegistry, "list"> | undefined,
    options: ResolveInstanceDefaultsOptions = {},
): DefaultLocalInstanceResolution & { availableInstances?: readonly string[] } {
    const { availableInstances, defaultInstance, invalidConfiguredDefault } = resolveDefaultsCore(
        {
            ...options,
            ...(explicitDefault === undefined ? {} : { explicitDefault }),
            ...(instances === undefined ? {} : { instances }),
        },
        true,
    );
    return {
        ...(availableInstances.length === 0 ? {} : { availableInstances }),
        ...(defaultInstance === undefined ? {} : { defaultInstance }),
        ...(invalidConfiguredDefault === undefined ? {} : { invalidConfiguredDefault }),
    };
}

function resolveDefaultsCore(
    options: ResolveDefaultLocalInstanceOptions,
    allowSingleNonLocalFallback: boolean,
): DefaultLocalInstanceResolution & { availableInstances: string[] } {
    const byName = new Map<string, InstanceDefaultCandidate>();
    const record = (
        config: Pick<ControlInstanceConfig, "createdAt" | "enabled" | "name" | "provider">,
        live: boolean,
    ) => {
        if (!config.enabled) return;
        const createdAt = config.createdAt ?? byName.get(config.name)?.createdAt;
        byName.set(config.name, {
            ...(createdAt === undefined ? {} : { createdAt }),
            enabled: true,
            live,
            name: config.name,
            provider: config.provider,
        });
    };
    for (const configured of options.configuredInstances ?? []) record(configured, false);
    for (const entry of options.instances?.list() ?? [])
        record(entry.config, isInstanceLive(entry));

    const enabled = [...byName.values()];
    const availableInstances = enabled
        .map((entry) => entry.name)
        .sort((a, b) => a.localeCompare(b));

    const explicit = options.explicitDefault?.trim() || undefined;
    if (explicit !== undefined) return { availableInstances, defaultInstance: explicit };

    const configuredDefault = options.configuredDefault?.trim() || undefined;
    if (configuredDefault !== undefined) {
        return byName.has(configuredDefault)
            ? { availableInstances, defaultInstance: configuredDefault }
            : { availableInstances, invalidConfiguredDefault: configuredDefault };
    }

    const bestLocal = enabled
        .filter((candidate) => candidate.provider === "local" && candidate.live)
        .sort((left, right) => {
            const leftKey = createdAtSortKey(left.createdAt);
            const rightKey = createdAtSortKey(right.createdAt);
            return leftKey !== rightKey ? leftKey - rightKey : left.name.localeCompare(right.name);
        })[0];
    if (bestLocal !== undefined) return { availableInstances, defaultInstance: bestLocal.name };

    if (allowSingleNonLocalFallback && enabled.length === 1 && enabled[0]!.provider !== "local") {
        return { availableInstances, defaultInstance: enabled[0]!.name };
    }
    return { availableInstances };
}

function createdAtSortKey(value: string | undefined): number {
    if (value === undefined) return Number.NEGATIVE_INFINITY;
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? Number.POSITIVE_INFINITY : parsed;
}

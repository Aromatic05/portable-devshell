import type { ControlInstanceConfig } from "@portable-devshell/shared";

import type { InstanceRegistry } from "../instance/Api.js";

export interface InstanceDefaultCandidate {
    readonly createdAt?: string;
    readonly enabled: boolean;
    readonly live: boolean;
    readonly name: string;
    readonly provider: ControlInstanceConfig["provider"];
}

export interface ResolveDefaultLocalInstanceOptions {
    readonly configuredDefault?: string;
    readonly configuredInstances?: readonly ControlInstanceConfig[];
    readonly explicitDefault?: string;
    readonly instances?: Pick<InstanceRegistry, "list">;
}

export interface DefaultLocalInstanceResolution {
    readonly defaultInstance?: string;
    /** Set when `control.defaultInstance` is configured but missing or disabled. */
    readonly invalidConfiguredDefault?: string;
}

export interface ResolveInstanceDefaultsOptions {
    readonly configuredDefault?: string;
    readonly configuredInstances?: readonly ControlInstanceConfig[];
}

export function isInstanceLive(
    instance: ReturnType<InstanceRegistry["list"]>[number],
): boolean {
    const snapshot = instance.supervision?.snapshot?.();
    if (snapshot === undefined) return false;
    return snapshot.ready === true || snapshot.daemonState === "starting";
}

/**
 * Deterministically resolves the default local instance for root binding:
 * 1. Explicit caller override (`explicitDefault`)
 * 2. Configured `control.defaultInstance` (never silently falls back if
 *    configured to a missing or disabled instance)
 * 3. Earliest static `createdAt` among currently live `local` instances
 *    (legacy instances without `createdAt` sort before newly stamped ones and
 *    tie-break by lexicographical `name` order)
 */
export function resolveDefaultLocalInstance(
    options: ResolveDefaultLocalInstanceOptions,
): DefaultLocalInstanceResolution {
    const enabled = collectEnabledCandidates(
        options.instances,
        options.configuredInstances,
    );
    return selectDefaultLocalFromCandidates(enabled, options);
}

export function resolveInstanceDefaults(
    explicitDefault: string | undefined,
    instances: Pick<InstanceRegistry, "list"> | undefined,
    options: ResolveInstanceDefaultsOptions = {},
): {
    availableInstances?: readonly string[];
    defaultInstance?: string;
    invalidConfiguredDefault?: string;
} {
    const enabled = collectEnabledCandidates(
        instances,
        options.configuredInstances,
    );
    const availableInstances = enabled
        .map((entry) => entry.name)
        .sort((left, right) => left.localeCompare(right));
    const localResolution = selectDefaultLocalFromCandidates(enabled, {
        ...(options.configuredDefault === undefined
            ? {}
            : { configuredDefault: options.configuredDefault }),
        ...(explicitDefault === undefined ? {} : { explicitDefault }),
    });
    let defaultInstance = localResolution.defaultInstance;
    if (
        defaultInstance === undefined &&
        localResolution.invalidConfiguredDefault === undefined &&
        enabled.length === 1 &&
        enabled[0]!.provider !== "local"
    ) {
        defaultInstance = enabled[0]!.name;
    }
    return {
        ...(availableInstances.length === 0 ? {} : { availableInstances }),
        ...(defaultInstance === undefined ? {} : { defaultInstance }),
        ...(localResolution.invalidConfiguredDefault === undefined
            ? {}
            : {
                  invalidConfiguredDefault:
                      localResolution.invalidConfiguredDefault,
              }),
    };
}

function selectDefaultLocalFromCandidates(
    enabled: readonly InstanceDefaultCandidate[],
    options: Pick<
        ResolveDefaultLocalInstanceOptions,
        "configuredDefault" | "explicitDefault"
    >,
): DefaultLocalInstanceResolution {
    const explicit = options.explicitDefault?.trim() || undefined;
    if (explicit !== undefined) {
        return { defaultInstance: explicit };
    }

    const configuredDefault = options.configuredDefault?.trim() || undefined;
    if (configuredDefault !== undefined) {
        if (enabled.some((candidate) => candidate.name === configuredDefault)) {
            return { defaultInstance: configuredDefault };
        }
        return { invalidConfiguredDefault: configuredDefault };
    }

    const liveLocals = enabled.filter(
        (candidate) => candidate.provider === "local" && candidate.live,
    );
    if (liveLocals.length === 0) {
        return {};
    }
    const sorted = [...liveLocals].sort(compareDefaultCandidates);
    return sorted[0] === undefined ? {} : { defaultInstance: sorted[0].name };
}

function collectEnabledCandidates(
    instances: Pick<InstanceRegistry, "list"> | undefined,
    configuredInstances: readonly ControlInstanceConfig[] | undefined,
): InstanceDefaultCandidate[] {
    const byName = new Map<string, InstanceDefaultCandidate>();
    for (const configured of configuredInstances ?? []) {
        if (!configured.enabled) continue;
        byName.set(configured.name, {
            ...(configured.createdAt === undefined
                ? {}
                : { createdAt: configured.createdAt }),
            enabled: true,
            live: false,
            name: configured.name,
            provider: configured.provider,
        });
    }
    for (const entry of instances?.list() ?? []) {
        if (!entry.config.enabled) continue;
        const existing = byName.get(entry.config.name);
        const createdAt = entry.config.createdAt ?? existing?.createdAt;
        byName.set(entry.config.name, {
            ...(createdAt === undefined ? {} : { createdAt }),
            enabled: true,
            live: isInstanceLive(entry),
            name: entry.config.name,
            provider: entry.config.provider,
        });
    }
    return [...byName.values()];
}

function compareDefaultCandidates(
    left: InstanceDefaultCandidate,
    right: InstanceDefaultCandidate,
): number {
    const leftTimestamp = parseCreatedAtSortKey(left.createdAt);
    const rightTimestamp = parseCreatedAtSortKey(right.createdAt);
    if (leftTimestamp !== rightTimestamp) {
        return leftTimestamp - rightTimestamp;
    }
    return left.name.localeCompare(right.name);
}

/**
 * Legacy instances without a persisted `createdAt` predate timestamping and
 * sort ahead of newly stamped instances (tie-breaking by `name.localeCompare`).
 * Malformed timestamps sort last.
 */
function parseCreatedAtSortKey(value: string | undefined): number {
    if (value === undefined) return Number.NEGATIVE_INFINITY;
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? Number.POSITIVE_INFINITY : parsed;
}

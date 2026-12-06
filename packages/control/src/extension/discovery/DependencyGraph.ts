import {
    satisfiesExtensionVersionRange,
    type ExtensionManifest,
} from "@portable-devshell/extension";

import { extensionDependencyUnsatisfied, extensionInvalid } from "../Errors.js";

export interface StartupDependencyPlan {
    readonly failures: ReadonlyMap<string, Error>;
    readonly order: readonly string[];
}

function allDeclaredDependencies(manifest: ExtensionManifest): string[] {
    const ids = new Set<string>([
        ...Object.keys(manifest.extensionDependencies ?? {}),
        ...Object.keys(manifest.optionalExtensionDependencies ?? {}),
    ]);
    return [...ids].sort((left, right) => left.localeCompare(right));
}

/**
 * Verify that the combined dependency graph (strong + optional) across
 * `manifests` is a strict DAG with no cycles.
 */
export function assertNoDependencyCycle(
    manifests: ReadonlyMap<string, ExtensionManifest>,
): void {
    const cycle = findFirstCycle(manifests);
    if (cycle !== undefined) {
        throw extensionInvalid(
            cycle[0]!,
            `has a circular extension dependency: ${cycle.join(" -> ")}`,
        );
    }
}

/**
 * Verify that every strong `extensionDependencies` entry declared by `manifest`
 * is present in `activeManifests` with a compatible version.
 */
export function assertStrongDependenciesSatisfied(
    id: string,
    manifest: ExtensionManifest,
    activeManifests: ReadonlyMap<string, ExtensionManifest>,
): void {
    const strongDeps = manifest.extensionDependencies;
    if (strongDeps === undefined) return;
    for (const depId of Object.keys(strongDeps).sort((a, b) =>
        a.localeCompare(b),
    )) {
        const range = strongDeps[depId]!;
        const depManifest = activeManifests.get(depId);
        if (depManifest === undefined) {
            throw extensionDependencyUnsatisfied(
                id,
                `requires enabled Extension ${depId} (${range})`,
                { dependencyId: depId, range },
            );
        }
        if (!satisfiesExtensionVersionRange(depManifest.version, range)) {
            throw extensionDependencyUnsatisfied(
                id,
                `requires Extension ${depId} matching ${range}, found ${depManifest.version}`,
                {
                    actualVersion: depManifest.version,
                    dependencyId: depId,
                    range,
                },
            );
        }
    }
}

/**
 * Verify that replacing `id` with `nextManifest` does not break any currently
 * enabled Extension that strongly depends on `id`.
 */
export function assertUpgradePreservesDependents(
    id: string,
    nextManifest: ExtensionManifest,
    activeManifests: ReadonlyMap<string, ExtensionManifest>,
): void {
    for (const otherId of [...activeManifests.keys()].sort((a, b) =>
        a.localeCompare(b),
    )) {
        if (otherId === id) continue;
        const otherManifest = activeManifests.get(otherId)!;
        const requiredRange = otherManifest.extensionDependencies?.[id];
        if (requiredRange === undefined) continue;
        if (!satisfiesExtensionVersionRange(nextManifest.version, requiredRange)) {
            throw extensionDependencyUnsatisfied(
                id,
                `version ${nextManifest.version} is incompatible with enabled dependent ${otherId} (requires ${requiredRange})`,
                {
                    dependentId: otherId,
                    nextVersion: nextManifest.version,
                    range: requiredRange,
                },
            );
        }
    }
}

/** Direct enabled Extensions that list `targetId` in `extensionDependencies`. */
export function listDirectStrongDependents(
    targetId: string,
    activeManifests: ReadonlyMap<string, ExtensionManifest>,
): readonly string[] {
    const dependents: string[] = [];
    for (const [id, manifest] of activeManifests) {
        if (id === targetId) continue;
        if (
            manifest.extensionDependencies !== undefined &&
            Object.hasOwn(manifest.extensionDependencies, targetId)
        ) {
            dependents.push(id);
        }
    }
    return dependents.sort((left, right) => left.localeCompare(right));
}

/**
 * Compute all enabled Extensions that transitively strongly depend on
 * `targetId`, returned in reverse topological order (dependents first,
 * `targetId` last).
 */
export function resolveCascadeDisableOrder(
    targetId: string,
    activeManifests: ReadonlyMap<string, ExtensionManifest>,
): readonly string[] {
    const affected = new Set<string>([targetId]);
    const queue = [targetId];
    while (queue.length > 0) {
        const current = queue.shift()!;
        for (const dependent of listDirectStrongDependents(
            current,
            activeManifests,
        )) {
            if (affected.has(dependent)) continue;
            affected.add(dependent);
            queue.push(dependent);
        }
    }
    const subgraph = new Map<string, ExtensionManifest>();
    for (const id of affected) {
        const manifest = activeManifests.get(id);
        if (manifest !== undefined) subgraph.set(id, manifest);
    }
    const topo = topologicalOrder(subgraph);
    const ordered = [...topo].reverse();
    if (!ordered.includes(targetId)) ordered.push(targetId);
    return ordered;
}

/**
 * Resolve startup ordering across enabled manifests:
 * - Marks Extensions participating in dependency cycles or with unsatisfied
 *   strong dependencies (transitively) as failed without crashing healthy
 *   independent Extensions.
 * - Returns surviving healthy Extensions in deterministic topological order
 *   (dependencies before dependents).
 */
export function resolveStartupDependencyPlan(
    manifests: ReadonlyMap<string, ExtensionManifest>,
): StartupDependencyPlan {
    const surviving = new Map<string, ExtensionManifest>(manifests);
    const failures = new Map<string, Error>();

    // Step 1: Identify and remove any nodes participating in a cycle.
    let cycle = findFirstCycle(surviving);
    while (cycle !== undefined) {
        const cycleLabel = cycle.join(" -> ");
        for (const nodeId of new Set(cycle)) {
            if (!surviving.has(nodeId)) continue;
            surviving.delete(nodeId);
            failures.set(
                nodeId,
                extensionInvalid(
                    nodeId,
                    `has a circular extension dependency: ${cycleLabel}`,
                ),
            );
        }
        cycle = findFirstCycle(surviving);
    }

    // Step 2: Fixed-point elimination of unsatisfied strong dependencies.
    let changed = true;
    while (changed) {
        changed = false;
        for (const id of [...surviving.keys()].sort((a, b) =>
            a.localeCompare(b),
        )) {
            const manifest = surviving.get(id)!;
            try {
                assertStrongDependenciesSatisfied(id, manifest, surviving);
            } catch (error) {
                surviving.delete(id);
                failures.set(
                    id,
                    error instanceof Error ? error : new Error(String(error)),
                );
                changed = true;
            }
        }
    }

    return {
        failures,
        order: topologicalOrder(surviving),
    };
}

function findFirstCycle(
    manifests: ReadonlyMap<string, ExtensionManifest>,
): readonly string[] | undefined {
    const state = new Map<string, 0 | 1 | 2>(); // 0=unvisited, 1=visiting, 2=done
    const stack: string[] = [];

    const visit = (id: string): readonly string[] | undefined => {
        state.set(id, 1);
        stack.push(id);
        const manifest = manifests.get(id)!;
        for (const depId of allDeclaredDependencies(manifest)) {
            if (!manifests.has(depId)) continue;
            const depState = state.get(depId) ?? 0;
            if (depState === 1) {
                const startIndex = stack.indexOf(depId);
                return [...stack.slice(startIndex), depId];
            }
            if (depState === 0) {
                const found = visit(depId);
                if (found !== undefined) return found;
            }
        }
        stack.pop();
        state.set(id, 2);
        return undefined;
    };

    for (const id of [...manifests.keys()].sort((a, b) => a.localeCompare(b))) {
        if ((state.get(id) ?? 0) !== 0) continue;
        const found = visit(id);
        if (found !== undefined) return found;
    }
    return undefined;
}

function topologicalOrder(
    manifests: ReadonlyMap<string, ExtensionManifest>,
): readonly string[] {
    const inDegree = new Map<string, number>();
    const reverseEdges = new Map<string, string[]>();
    const ids = [...manifests.keys()].sort((left, right) =>
        left.localeCompare(right),
    );
    for (const id of ids) {
        inDegree.set(id, 0);
        reverseEdges.set(id, []);
    }
    for (const id of ids) {
        const manifest = manifests.get(id)!;
        for (const depId of allDeclaredDependencies(manifest)) {
            if (!manifests.has(depId)) continue;
            reverseEdges.get(depId)!.push(id);
            inDegree.set(id, (inDegree.get(id) ?? 0) + 1);
        }
    }
    const ready = ids.filter((id) => inDegree.get(id) === 0);
    const order: string[] = [];
    while (ready.length > 0) {
        ready.sort((left, right) => left.localeCompare(right));
        const current = ready.shift()!;
        order.push(current);
        for (const dependent of reverseEdges.get(current)!) {
            const nextDegree = (inDegree.get(dependent) ?? 1) - 1;
            inDegree.set(dependent, nextDegree);
            if (nextDegree === 0) ready.push(dependent);
        }
    }
    return order;
}

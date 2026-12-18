import { loadInstanceAudit } from "@portable-devshell/shared";
import type { TuiDomainSession } from "./Client.js";

export async function refreshTuiInstance(
    domains: TuiDomainSession,
    instance: string,
): Promise<void> {
    const runtime = domains.runtime(instance);
    await Promise.all([
        runtime.load(),
        domains.approval(instance).load(),
        domains.goals.load(instance),
    ]);
}

export async function refreshTuiAudit(
    domains: TuiDomainSession,
    instance: string,
): Promise<void> {
    await refreshTuiAuditInstances(domains, [instance]);
}

export async function refreshTuiAuditInstances(
    domains: TuiDomainSession,
    instances: readonly string[],
): Promise<void> {
    await Promise.all([
        domains.context.refresh(),
        ...instances.map((instance) => loadInstanceAudit(domains, instance)),
    ]);
}

export async function refreshTuiGoals(domains: TuiDomainSession, instance: string): Promise<void> {
    await domains.goals.load(instance);
}

export async function refreshTuiAll(domains: TuiDomainSession): Promise<void> {
    await Promise.all([
        domains.config.refresh(),
        domains.instances.refresh(),
        domains.context.refresh(),
        domains.artifact.refresh(),
        domains.overview.refresh(),
        domains.mcp.refresh(),
        domains.extension.refreshCatalogs(),
        domains.messagePreferences.refresh(),
    ]);
}

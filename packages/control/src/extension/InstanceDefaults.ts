import type { InstanceRegistry } from "../instance/Api.js";

export function resolveInstanceDefaults(
    explicitDefault: string | undefined,
    instances: Pick<InstanceRegistry, "list"> | undefined,
): { availableInstances?: readonly string[]; defaultInstance?: string } {
    const enabled = (instances?.list() ?? []).filter((entry) => entry.config.enabled);
    const availableInstances = enabled
        .map((entry) => entry.config.name)
        .sort((left, right) => left.localeCompare(right));
    let defaultInstance = explicitDefault?.trim() || undefined;
    if (defaultInstance === undefined) {
        if (enabled.length === 1) {
            defaultInstance = enabled[0]!.config.name;
        } else {
            const localEnabled = enabled.filter(
                (entry) => entry.config.provider === "local",
            );
            if (localEnabled.length === 1) {
                defaultInstance = localEnabled[0]!.config.name;
            }
        }
    }
    return {
        ...(availableInstances.length === 0 ? {} : { availableInstances }),
        ...(defaultInstance === undefined ? {} : { defaultInstance }),
    };
}

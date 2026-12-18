export type CapabilityHostInterface = "secret.store";

export type CapabilityHostInterfaceGrants = Readonly<
    Record<string, readonly CapabilityHostInterface[]>
>;

export const DEFAULT_CAPABILITY_HOST_INTERFACE_GRANTS: CapabilityHostInterfaceGrants =
    Object.freeze({
        secret: Object.freeze(["secret.store"] as const),
    });

export function hasCapabilityHostInterface(
    extensionId: string | undefined,
    hostInterface: CapabilityHostInterface,
    grants: CapabilityHostInterfaceGrants = DEFAULT_CAPABILITY_HOST_INTERFACE_GRANTS,
): boolean {
    if (extensionId === undefined) return false;
    const allowed = grants[extensionId];
    return allowed !== undefined && allowed.includes(hostInterface);
}

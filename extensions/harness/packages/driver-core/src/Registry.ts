import type { DriverCapabilities, DriverKind } from "@portable-devshell/harness-contracts";

import type { EngineDriver } from "./Driver.js";

export type DriverCapabilityKey = keyof DriverCapabilities;

export type RequiredDriverCapabilities =
    readonly DriverCapabilityKey[] | Partial<DriverCapabilities>;

export class DriverCapabilityError extends Error {
    readonly driverKind: DriverKind;
    readonly missingCapabilities: readonly DriverCapabilityKey[];

    constructor(driverKind: DriverKind, missingCapabilities: readonly DriverCapabilityKey[]) {
        super(
            `Driver "${driverKind}" does not support required capabilities: ${missingCapabilities.join(", ")}`,
        );
        this.name = "DriverCapabilityError";
        this.driverKind = driverKind;
        this.missingCapabilities = missingCapabilities;
    }
}

function isCapabilityList(
    value: RequiredDriverCapabilities,
): value is readonly DriverCapabilityKey[] {
    return Array.isArray(value);
}

export function assertCapabilities(
    driver: EngineDriver,
    required: RequiredDriverCapabilities,
): void {
    const requiredKeys: DriverCapabilityKey[] = isCapabilityList(required)
        ? [...required]
        : (Object.keys(required) as DriverCapabilityKey[]).filter((key) => required[key] === true);

    const missing = requiredKeys.filter((key) => !driver.capabilities[key]);
    if (missing.length > 0) {
        throw new DriverCapabilityError(driver.kind, missing);
    }
}

export class DriverRegistry {
    private readonly drivers = new Map<DriverKind, EngineDriver>();

    register(driver: EngineDriver): this {
        this.drivers.set(driver.kind, driver);
        return this;
    }

    unregister(kind: DriverKind): boolean {
        return this.drivers.delete(kind);
    }

    has(kind: DriverKind): boolean {
        return this.drivers.has(kind);
    }

    get(kind: DriverKind): EngineDriver | undefined {
        return this.drivers.get(kind);
    }

    require(kind: DriverKind): EngineDriver {
        const driver = this.drivers.get(kind);
        if (!driver) {
            throw new Error(`No engine driver registered for kind "${kind}"`);
        }
        return driver;
    }

    list(): EngineDriver[] {
        return [...this.drivers.values()];
    }

    async disposeAll(): Promise<void> {
        const drivers = [...this.drivers.values()];
        this.drivers.clear();
        await Promise.allSettled(drivers.map(async (driver) => driver.dispose?.()));
    }
}

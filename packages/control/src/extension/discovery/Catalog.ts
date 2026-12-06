import { routes, streams, type ControlRouteDeclaration } from "@portable-devshell/extension/control";
import type {
    ExtensionManifest,
    ExtensionPointDeclaration,
    ExtensionSecretSlotDeclaration,
} from "@portable-devshell/extension";

import { ExtensionPointRegistry } from "../registration/PointRegistry.js";
import { readExtensionDeclarations } from "../registration/Registration.js";

export interface ExtensionCatalogRegistration {
    readonly declaration: ExtensionPointDeclaration;
    readonly extensionId: string;
    readonly generation: string;
    readonly id: string;
    readonly pointId: string;
}

export interface ExtensionCatalogGeneration {
    readonly generation: string;
    readonly manifest: ExtensionManifest;
}

/** Static manifest-backed catalog. Runtime bindings remain generation-owned elsewhere. */
export class ExtensionCatalog {
    readonly #extensions = new Map<string, ExtensionCatalogGeneration>();
    readonly #points: ExtensionPointRegistry;
    readonly #registrations = new Map<string, ExtensionCatalogRegistration>();

    constructor(points: ExtensionPointRegistry) {
        this.#points = points;
    }

    get(pointId: string, id: string): ExtensionCatalogRegistration | undefined {
        return this.#registrations.get(registrationKey(pointId, id));
    }

    getExtension(extensionId: string): ExtensionCatalogGeneration | undefined {
        return this.#extensions.get(extensionId);
    }

    listManifests(): ReadonlyMap<string, ExtensionManifest> {
        const manifests = new Map<string, ExtensionManifest>();
        for (const [extensionId, entry] of this.#extensions) {
            manifests.set(extensionId, entry.manifest);
        }
        return manifests;
    }

    list(pointId: string): readonly ExtensionCatalogRegistration[] {
        return [...this.#registrations.values()]
            .filter((registration) => registration.pointId === pointId)
            .sort(
                (left, right) =>
                    left.id.localeCompare(right.id) ||
                    left.extensionId.localeCompare(right.extensionId),
            );
    }

    listSecretSlots(): readonly {
        readonly extensionId: string;
        readonly slots: readonly ExtensionSecretSlotDeclaration[];
    }[] {
        const out: {
            readonly extensionId: string;
            readonly slots: readonly ExtensionSecretSlotDeclaration[];
        }[] = [];
        for (const [extensionId, entry] of this.#extensions) {
            const slots = entry.manifest.secrets?.slots;
            if (slots !== undefined && slots.length > 0) {
                out.push({ extensionId, slots });
            }
        }
        out.sort((left, right) => left.extensionId.localeCompare(right.extensionId));
        return out;
    }

    remove(extensionId: string): void {
        this.#extensions.delete(extensionId);
        for (const [key, registration] of this.#registrations) {
            if (registration.extensionId === extensionId)
                this.#registrations.delete(key);
        }
    }

    assertCanReplace(
        extensionId: string,
        generation: string,
        manifest: ExtensionManifest,
    ): void {
        this.#prepare(extensionId, generation, manifest);
    }

    replace(
        extensionId: string,
        generation: string,
        manifest: ExtensionManifest,
    ): void {
        const registrations = this.#prepare(extensionId, generation, manifest);
        this.remove(extensionId);
        this.#extensions.set(
            extensionId,
            Object.freeze({ generation, manifest }),
        );
        for (const registration of registrations) {
            this.#registrations.set(
                registrationKey(registration.pointId, registration.id),
                registration,
            );
        }
    }

    #prepare(
        extensionId: string,
        generation: string,
        manifest: ExtensionManifest,
    ): readonly ExtensionCatalogRegistration[] {
        if (manifest.id !== extensionId) {
            throw new TypeError(
                `Extension generation ${generation} declares id ${manifest.id}, expected ${extensionId}.`,
            );
        }
        const registrations = readExtensionDeclarations(
            manifest,
            this.#points,
        ).map((entry) =>
            Object.freeze({
                declaration: entry.declaration,
                extensionId,
                generation,
                id: entry.id,
                pointId: entry.pointId,
            }),
        );
        for (const registration of registrations) {
            const existing = this.#registrations.get(
                registrationKey(registration.pointId, registration.id),
            );
            if (existing === undefined || existing.extensionId === extensionId)
                continue;
            throw new TypeError(
                `Extension registration conflict for ${registration.pointId}/${registration.id}: ` +
                    `${extensionId} and ${existing.extensionId}.`,
            );
        }
        const addresses = new Set<string>();
        const retained = [...this.#registrations.values()].filter(
            (entry) => entry.extensionId !== extensionId,
        );
        for (const entry of [...retained, ...registrations]) {
            if (entry.pointId !== routes.id && entry.pointId !== streams.id) continue;
            const declaration = entry.declaration as ControlRouteDeclaration;
            // Operations and streams share the endpoint module namespace.
            const key = JSON.stringify([declaration.scope, declaration.module, declaration.operation]);
            if (addresses.has(key)) {
                throw new TypeError(
                    `Control route ${declaration.scope}/${declaration.module}/${declaration.operation} is registered more than once.`,
                );
            }
            addresses.add(key);
        }
        return registrations;
    }
}

function registrationKey(pointId: string, id: string): string {
    return `${pointId}\u0000${id}`;
}

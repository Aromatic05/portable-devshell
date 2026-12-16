import type { ExtensionSecretSlotDeclaration } from "@portable-devshell/extension";
import type { ExtensionContextEnvironmentRetiredEvent } from "@portable-devshell/extension/context";
import type {
    ExtensionCatalogSnapshot,
    ExtensionSnapshot,
    ExtensionRemoveResult,
    ExtensionRuntimeRecord,
} from "@portable-devshell/shared";

import type { ExtensionCatalogRegistration } from "./discovery/Catalog.js";
import type { ExtensionChangeHub } from "./manager/Change.js";
import type { ExtensionGenerationLease } from "./registration/Generation.js";
import type { ExtensionRuntimeRegistration } from "./registration/Registration.js";
export type {
    CliCommandPort,
    DowngradedCliCommandExecutor,
} from "./api/point/cli/Endpoint.js";
export type { TuiPagePort } from "./api/point/tui/Service.js";

export interface ExtensionRegistrationLease {
    extensionId: string;
    lease: ExtensionGenerationLease;
    registration: ExtensionRuntimeRegistration;
}

export interface ExtensionControlPort {
    disable(id: string, options?: { cascade?: boolean }): Promise<void>;
    enable(id: string): Promise<void>;
    install(
        sourcePath: string,
        options?: { expectedExtensionId?: string },
    ): Promise<ExtensionRuntimeRecord>;
    list(): Promise<ExtensionRuntimeRecord[]>;
    reload(id: string): Promise<void>;
    remove(id: string, purge: boolean): Promise<ExtensionRemoveResult>;
}

export interface ExtensionRuntime {
    readonly changes: ExtensionChangeHub;
    readonly control: ExtensionControlPort;
    snapshot(catalogs: () => ExtensionCatalogSnapshot): Promise<ExtensionSnapshot>;
    acquireRegistration(
        pointId: string,
        id: string,
        expected?: Pick<ExtensionCatalogRegistration, "extensionId" | "declaration">,
    ): Promise<ExtensionRegistrationLease>;
    contextEnvironmentRetired(
        input: ExtensionContextEnvironmentRetiredEvent,
    ): Promise<void>;
    generationDirectory(id: string, generation: string): string;
    installBuiltin(
        id: string,
        sourcePath: string,
    ): Promise<ExtensionRuntimeRecord>;
    listDeclarations(pointId: string): readonly ExtensionCatalogRegistration[];
    listSecretSlots?(): readonly {
        readonly extensionId: string;
        readonly slots: readonly ExtensionSecretSlotDeclaration[];
    }[];
    onChange(listener: () => void): () => void;
    retireInstanceGeneration(instance: string): Promise<void>;
    start(): Promise<void>;
    stop(): Promise<void>;
}

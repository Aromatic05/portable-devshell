import type { ExtensionSecretSlotDeclaration } from "@portable-devshell/extension";
import type { ExtensionContextEnvironmentRetiredEvent } from "@portable-devshell/extension/context";
import type { WebPageRequest } from "@portable-devshell/extension/web";
import type {
    ExtensionCatalogSnapshot,
    ExtensionSnapshot,
    ExtensionRemoveResult,
    ExtensionRuntimeRecord,
    WebApplicationDescriptor,
    WebPageDescriptor,
    WebPageSnapshot,
} from "@portable-devshell/shared";

import type { ExtensionCatalogRegistration } from "./discovery/Catalog.js";
import type { ObjectRegistry } from "../object/Api.js";
import type { ExtensionGenerationLease } from "./registration/Generation.js";
import type { ExtensionRuntimeRegistration } from "./registration/Registration.js";
export type { CliCommandPort, DowngradedCliCommandExecutor } from "./api/point/cli/Endpoint.js";
export type { SkillHubInstanceTarget, SkillHubOptions } from "./api/point/skill/Hub.js";
export type { TuiPagePort } from "./api/point/tui/Service.js";

export interface WebApplicationCatalogPort {
    list(): readonly WebApplicationDescriptor[];
}

export interface WebPagePort {
    invoke(
        pageId: string,
        request: WebPageRequest,
        context: { localOwner?: boolean; requestId: string; signal: AbortSignal },
    ): Promise<WebPageSnapshot>;
    list(): readonly WebPageDescriptor[];
}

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

export interface ExtensionContributionSummary {
    readonly id: string;
    readonly scopeLevel?: string;
    readonly summary?: string;
}

export interface ExtensionSecretSlotStatus {
    readonly configured: boolean;
    readonly key: string;
    readonly optional: boolean;
    readonly summary: string;
    readonly visibility: string;
}

export interface ExtensionAssetsSummary {
    readonly bundles: readonly { readonly generation: string }[];
    readonly declared: boolean;
}

export interface ExtensionMetadataView {
    readonly assets: ExtensionAssetsSummary;
    readonly capabilities: readonly string[];
    readonly configPath?: string;
    readonly contributions: Readonly<Record<string, readonly ExtensionContributionSummary[]>>;
    readonly hasConfig: boolean;
    readonly secretSlots: readonly ExtensionSecretSlotStatus[];
}

export interface ExtensionRuntime {
    readonly objectRegistry: ObjectRegistry;
    readonly control: ExtensionControlPort;
    snapshot(catalogs: () => ExtensionCatalogSnapshot): Promise<ExtensionSnapshot>;
    acquireRegistration(
        pointId: string,
        id: string,
        expected?: Pick<ExtensionCatalogRegistration, "extensionId" | "declaration">,
    ): Promise<ExtensionRegistrationLease>;
    contextEnvironmentRetired(input: ExtensionContextEnvironmentRetiredEvent): Promise<void>;
    ensureExtensionNode?(id: string): void;
    generationDirectory(id: string, generation: string): string;
    inspectExtension?(id: string): Promise<ExtensionMetadataView | undefined>;
    installBuiltin(id: string, sourcePath: string): Promise<ExtensionRuntimeRecord>;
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

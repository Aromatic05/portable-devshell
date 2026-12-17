import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import type { InstanceRegistry } from "../instance/Api.js";
import type { ObjectRegistry, RevocationLease } from "../object/Api.js";
import type {
    ArtifactDirectoryCommitInput,
    ArtifactDirectoryRecord,
    ArtifactEventType,
    ArtifactImageContent,
    ArtifactSnapshot,
    ArtifactShareInput,
    ArtifactShareResult,
    ArtifactShareRevokeResult,
    ArtifactTargetDescriptor,
    ArtifactTransferRecord,
    ArtifactTransferResult,
    ArtifactTransferStartInput,
    ArtifactViewImageInput,
    ArtifactViewImageResult,
    ControlConfig,
    ControlPathHome,
    JsonValue,
    MessageStream,
} from "@portable-devshell/shared";

export type ArtifactEventRecorder = (instance: string, type: ArtifactEventType, data?: JsonValue) => void;

export interface ArtifactHttpHost {
    registerRawRoute(
        method: "delete" | "get" | "head" | "options" | "post",
        path: string,
        handler: (
            request: IncomingMessage,
            response: ServerResponse,
        ) => void | Promise<void>,
    ): () => void;
}

export interface ArtifactRuntimeOptions {
    config: () => ControlConfig;
    controlPaths: ControlPathHome;
    homeDirectory?: string;
    instances: InstanceRegistry;
    objectRegistry?: ObjectRegistry;
}

export interface ArtifactDirectoryManifestResult {
    entryCount: number;
    logicalBytes: number;
    manifestBlake3: string;
}

export interface ArtifactDirectoryArchiveLimits {
    maxEntries?: number;
    maxFileBytes?: number;
    maxLogicalBytes?: number;
}

export interface ArtifactImageApi {
    persistImage?(
        bytes: Buffer,
        mediaType?: import("@portable-devshell/shared").ArtifactImageMediaType,
    ): Promise<ArtifactImageContent>;
    readImage(imageRef: string): Promise<ArtifactImageContent>;
    viewImage(
        input: ArtifactViewImageInput,
        defaultInstance: string,
        signal?: AbortSignal,
    ): Promise<ArtifactViewImageResult>;
}

export interface ArtifactOwnershipOptions {
    readonly createdByContextId?: string;
    readonly lease?: RevocationLease;
    readonly ownerInstanceId?: string;
    readonly targetInstanceId?: string;
}

export interface ArtifactManagementApi {
    commitDirectory(
        instance: string,
        input: ArtifactDirectoryCommitInput,
    ): Promise<ArtifactDirectoryRecord>;
    inspectDirectory(
        instance: string,
        artifactId: string,
    ): Promise<ArtifactDirectoryRecord | undefined>;
    listDirectories(instance: string): Promise<readonly ArtifactDirectoryRecord[]>;
    retainText(instance: string, text: string): Promise<{ path: string; sourceBytes: number; expiresAtMs: number }>;
    createShare(
        input: ArtifactShareInput,
        defaultInstance: string,
        ownership?: ArtifactOwnershipOptions,
    ): Promise<ArtifactShareResult>;
    listShares(): ArtifactShareResult[];
    revokeShare(shareId: string): Promise<ArtifactShareRevokeResult>;
    startTransfer(
        input: ArtifactTransferStartInput,
        defaultInstance: string,
        ownership?: ArtifactOwnershipOptions,
    ): Promise<ArtifactTransferResult>;
    getTransfer(transferId: string): ArtifactTransferRecord;
    listTransfers(): ArtifactTransferRecord[];
    cancelTransfer(transferId: string): Promise<ArtifactTransferResult>;
    waitForTransfer(transferId: string): Promise<ArtifactTransferRecord>;
}

export interface ArtifactRouteApi extends ArtifactImageApi, ArtifactManagementApi {
    snapshot(): ArtifactSnapshot;
    subscribe(
        stream: MessageStream,
        fromSeq: number,
        signal?: AbortSignal,
    ): Promise<void>;
}

export interface ArtifactApi extends ArtifactRouteApi {
    retireInstance(instance: string, instanceId?: string): Promise<void>;
}

export interface ArtifactRuntime {
    readonly service: ArtifactApi;
    installHttpRoute(
        server: ArtifactHttpHost & { readonly address: AddressInfo | string | null },
        publicBaseUrl?: string,
    ): () => void;
    start(): Promise<void>;
    stop(): Promise<void>;
    transferHostPath(
        sourcePath: string,
        target: ArtifactTargetDescriptor,
        overwrite?: boolean,
        signal?: AbortSignal,
    ): Promise<ArtifactTransferRecord>;
}

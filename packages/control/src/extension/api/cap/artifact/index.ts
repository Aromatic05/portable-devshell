import {
    Input,
    type ArtifactShareInput,
    type ArtifactShareResult,
    type ArtifactSourceDescriptor,
    type ArtifactTargetDescriptor,
    type ArtifactTransferRecord,
    type ArtifactTransferResult,
    type ArtifactTransferStartInput,
} from "@portable-devshell/shared";
import type {
    ExtensionArtifactCapability,
    ExtensionArtifactDirectoryCommitInput,
    ExtensionArtifactDirectoryRecord,
    ExtensionArtifactShareInput,
    ExtensionArtifactShareRecord,
    ExtensionArtifactShareRevokeResult,
    ExtensionArtifactSource,
    ExtensionArtifactTarget,
    ExtensionArtifactTransferInput,
    ExtensionArtifactTransferRecord,
    ExtensionArtifactTransferResult,
} from "@portable-devshell/extension/artifact";
import type { ArtifactManagementApi, ArtifactOwnershipOptions } from "../../../../artifact/Api.js";

export interface ExtensionArtifactCapabilityControlOptions {
    allowed: boolean;
    extensionId: string;
    service: ArtifactManagementApi;
}

/** Public Artifact management capability backed by the Control-owned Artifact domain. */
export class ExtensionArtifactCapabilityControl implements ExtensionArtifactCapability {
    readonly #allowed: boolean;
    readonly #extensionId: string;
    readonly #service: ArtifactManagementApi;

    constructor(options: ExtensionArtifactCapabilityControlOptions) {
        this.#allowed = options.allowed;
        this.#extensionId = options.extensionId;
        this.#service = options.service;
    }

    async commitDirectory(
        input: ExtensionArtifactDirectoryCommitInput,
    ): Promise<ExtensionArtifactDirectoryRecord> {
        this.#assertAllowed();
        return await this.#service.commitDirectory(
            requireText(input.instance, "instance"),
            Input.compact({
                entries: input.entries,
                kind: input.kind,
                removeStaging: input.removeStaging,
                stagingPath: input.stagingPath,
                ttlSeconds: input.ttlSeconds,
            }),
        );
    }

    async inspectDirectory(
        instance: string,
        artifactId: string,
    ): Promise<ExtensionArtifactDirectoryRecord | undefined> {
        this.#assertAllowed();
        return await this.#service.inspectDirectory(
            requireText(instance, "instance"),
            requireText(artifactId, "artifactId"),
        );
    }

    async listDirectories(instance: string): Promise<readonly ExtensionArtifactDirectoryRecord[]> {
        this.#assertAllowed();
        return await this.#service.listDirectories(requireText(instance, "instance"));
    }

    async retainText(
        instance: string,
        text: string,
    ): Promise<{ path: string; sourceBytes: number; expiresAtMs: number }> {
        this.#assertAllowed();
        return await this.#service.retainText(requireText(instance, "instance"), text);
    }

    async createShare(
        input: ExtensionArtifactShareInput,
        ownership?: ArtifactOwnershipOptions,
    ): Promise<ExtensionArtifactShareRecord> {
        this.#assertAllowed();
        return toShareRecord(
            await this.#service.createShare(
                toShareInput(input),
                input.authorityInstance,
                ownership,
            ),
        );
    }

    async listShares(): Promise<readonly ExtensionArtifactShareRecord[]> {
        this.#assertAllowed();
        return this.#service.listShares().map(toShareRecord);
    }

    async revokeShare(shareId: string): Promise<ExtensionArtifactShareRevokeResult> {
        this.#assertAllowed();
        return await this.#service.revokeShare(requireText(shareId, "shareId"));
    }

    async startTransfer(
        input: ExtensionArtifactTransferInput,
        ownership?: ArtifactOwnershipOptions,
    ): Promise<ExtensionArtifactTransferResult> {
        this.#assertAllowed();
        return toTransferResult(
            await this.#service.startTransfer(
                toTransferStartInput(input),
                input.authorityInstance,
                ownership,
            ),
        );
    }

    async getTransfer(transferId: string): Promise<ExtensionArtifactTransferRecord> {
        this.#assertAllowed();
        return toTransferRecord(this.#service.getTransfer(requireText(transferId, "transferId")));
    }

    async listTransfers(): Promise<readonly ExtensionArtifactTransferRecord[]> {
        this.#assertAllowed();
        return this.#service.listTransfers().map(toTransferRecord);
    }

    async cancelTransfer(transferId: string): Promise<ExtensionArtifactTransferResult> {
        this.#assertAllowed();
        return toTransferResult(
            await this.#service.cancelTransfer(requireText(transferId, "transferId")),
        );
    }

    async waitForTransfer(transferId: string): Promise<ExtensionArtifactTransferRecord> {
        this.#assertAllowed();
        return toTransferRecord(
            await this.#service.waitForTransfer(requireText(transferId, "transferId")),
        );
    }

    #assertAllowed(): void {
        if (!this.#allowed)
            throw new Error(
                `Extension ${this.#extensionId} did not declare the artifacts capability.`,
            );
    }
}

function toShareInput(input: ExtensionArtifactShareInput): ArtifactShareInput {
    const common = {
        ...Input.compact({
            expiresInSeconds: input.expiresInSeconds,
            maxDownloads: input.maxDownloads,
        }),
        instance: requireText(input.source.instance, "source.instance"),
    };
    return input.source.handle !== undefined
        ? { ...common, handle: requireText(input.source.handle, "source.handle") }
        : {
              ...common,
              path: requireText(input.source.path, "source.path"),
              workspace: requireText(input.source.workspace, "source.workspace"),
          };
}

function toTransferStartInput(input: ExtensionArtifactTransferInput): ArtifactTransferStartInput {
    const common = {
        ...Input.compact({ overwrite: input.overwrite }),
        instance: requireText(input.source.instance, "source.instance"),
        operation: "start" as const,
        targetInstance: requireText(input.target.instance, "target.instance"),
        targetPath: requireText(input.target.path, "target.path"),
        targetWorkspace: requireText(input.target.workspace, "target.workspace"),
    };
    return input.source.handle !== undefined
        ? { ...common, handle: requireText(input.source.handle, "source.handle") }
        : {
              ...common,
              sourcePath: requireText(input.source.path, "source.path"),
              sourceWorkspace: requireText(input.source.workspace, "source.workspace"),
          };
}

function toShareRecord(v: ArtifactShareResult): ExtensionArtifactShareRecord {
    return {
        ...Input.compact({
            createdByContextId: v.createdByContextId,
            downloadCount: v.downloadCount,
            maxDownloads: v.maxDownloads,
            ownerInstanceId: v.ownerInstanceId,
        }),
        blake3: v.blake3,
        bytes: v.bytes,
        downloadName: v.downloadName,
        expiresAtMs: v.expiresAtMs,
        mediaType: v.mediaType,
        shareId: v.shareId,
        source: toSource(v.source),
        state: v.state,
        url: v.url,
    };
}

function toTransferResult(v: ArtifactTransferResult): ExtensionArtifactTransferResult {
    return { operation: v.operation, transfer: toTransferRecord(v.transfer) };
}

function toTransferRecord(v: ArtifactTransferRecord): ExtensionArtifactTransferRecord {
    return {
        ...Input.compact({
            completedAt: v.completedAt,
            createdByContextId: v.createdByContextId,
            failure: v.failure === undefined ? undefined : { ...v.failure },
            ownerInstanceId: v.ownerInstanceId,
            payload: v.payload === undefined ? undefined : { ...v.payload },
            startedAt: v.startedAt,
            targetInstanceId: v.targetInstanceId,
            totalBytes: v.totalBytes,
        }),
        createdAt: v.createdAt,
        source: toSource(v.source),
        status: v.status,
        target: toTarget(v.target),
        transferId: v.transferId,
        transferredBytes: v.transferredBytes,
        updatedAt: v.updatedAt,
    };
}

function toSource(value: ArtifactSourceDescriptor): ExtensionArtifactSource {
    if (value.handle !== undefined) return { handle: value.handle, instance: value.instance };
    if (value.path !== undefined && value.workspace !== undefined) {
        return { instance: value.instance, path: value.path, workspace: value.workspace };
    }
    throw new Error("Artifact source record is missing its handle or path/workspace identity.");
}

function toTarget(value: ArtifactTargetDescriptor): ExtensionArtifactTarget {
    if (value.workspace === undefined)
        throw new Error("Artifact target record is missing its workspace identity.");
    return { instance: value.instance, path: value.path, workspace: value.workspace };
}

function requireText(value: string, field: string): string {
    if (value.trim().length > 0) return value;
    throw new TypeError(`Extension artifacts ${field} must be a non-empty string.`);
}

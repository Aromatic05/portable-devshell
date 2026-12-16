export type ExtensionArtifactShareState =
    "active" | "exhausted" | "expired" | "revoked";

export type ExtensionArtifactTransferStatus =
    | "queued"
    | "preparing"
    | "transferring"
    | "verifying"
    | "committing"
    | "completed"
    | "failed"
    | "cancelling"
    | "cancelled"
    | "interrupted";

export type ExtensionArtifactSource =
    | {
          handle: string;
          instance: string;
          path?: never;
          workspace?: never;
      }
    | {
          handle?: never;
          instance: string;
          path: string;
          workspace: string;
      };

export interface ExtensionArtifactTarget {
    instance: string;
    path: string;
    workspace: string;
}

export interface ExtensionArtifactShareInput {
    authorityInstance: string;
    expiresInSeconds?: number;
    maxDownloads?: number;
    source: ExtensionArtifactSource;
}

export interface ExtensionArtifactShareRecord {
    blake3: string;
    bytes: number;
    createdByContextId?: string;
    downloadCount?: number;
    downloadName: string;
    expiresAtMs: number;
    maxDownloads?: number;
    mediaType: string;
    ownerInstanceId?: string;
    shareId: string;
    source: ExtensionArtifactSource;
    state: ExtensionArtifactShareState;
    url: string;
}

export interface ExtensionArtifactShareRevokeResult {
    revoked: true;
    shareId: string;
}

export interface ExtensionArtifactTransferFailure {
    code: string;
    message: string;
    retryable: boolean;
}

export interface ExtensionArtifactTransferPayload {
    entryCount?: number;
    logicalBytes?: number;
    manifestBlake3?: string;
    mediaType: string;
    name: string;
    payloadBlake3: string;
    payloadBytes: number;
    type: "directoryArchive" | "file" | "stderr" | "stdout";
}

export interface ExtensionArtifactTransferRecord {
    completedAt?: string;
    createdAt: string;
    createdByContextId?: string;
    failure?: ExtensionArtifactTransferFailure;
    ownerInstanceId?: string;
    payload?: ExtensionArtifactTransferPayload;
    source: ExtensionArtifactSource;
    startedAt?: string;
    status: ExtensionArtifactTransferStatus;
    target: ExtensionArtifactTarget;
    targetInstanceId?: string;
    totalBytes?: number;
    transferId: string;
    transferredBytes: number;
    updatedAt: string;
}

export interface ExtensionArtifactTransferInput {
    authorityInstance: string;
    overwrite?: boolean;
    source: ExtensionArtifactSource;
    target: ExtensionArtifactTarget;
}

export interface ExtensionArtifactTransferResult {
    operation: "cancel" | "start" | "status";
    transfer: ExtensionArtifactTransferRecord;
}

export interface ExtensionArtifactDirectoryEntry {
    /** Relative POSIX path inside the bundle directory (no leading slash, no `..`). */
    readonly path: string;
    /** Base64-encoded binary content (mutually exclusive with `utf8`). */
    readonly base64?: string;
    /** UTF-8 text content (mutually exclusive with `base64`). */
    readonly utf8?: string;
}

export interface ExtensionArtifactDirectoryCommitInput {
    /** Inline file entries to materialize atomically into a read-only Worker directory bundle. */
    readonly entries?: readonly ExtensionArtifactDirectoryEntry[];
    /** Target Worker instance name where the real directory Artifact will live. */
    readonly instance: string;
    /** Optional semantic kind label (e.g. "web.fetch", "web.search"). */
    readonly kind?: string;
    /** Remove the Worker staging directory after successful commit (only when `stagingPath` is used). */
    readonly removeStaging?: boolean;
    /** Existing real staging directory path on the target Worker to validate and atomically commit. */
    readonly stagingPath?: string;
    /** Optional retention TTL in seconds (bounded by Worker policy). */
    readonly ttlSeconds?: number;
}

export interface ExtensionArtifactDirectoryRecord {
    readonly artifactId: string;
    readonly blake3: string;
    readonly bytes: number;
    readonly createdAtMs: number;
    readonly expiresAtMs: number;
    readonly fileCount: number;
    readonly kind?: string;
    /** Real absolute read-only directory path on the target Worker. */
    readonly path: string;
}

/** Host-owned Artifact management operations available to an Extension generation. */
export interface ExtensionArtifactCapability {
    commitDirectory(
        input: ExtensionArtifactDirectoryCommitInput,
    ): Promise<ExtensionArtifactDirectoryRecord>;
    inspectDirectory(
        instance: string,
        artifactId: string,
    ): Promise<ExtensionArtifactDirectoryRecord | undefined>;
    listDirectories(
        instance: string,
    ): Promise<readonly ExtensionArtifactDirectoryRecord[]>;
    retainText(instance: string, text: string): Promise<{ path: string; sourceBytes: number; expiresAtMs: number }>;
    cancelTransfer(
        transferId: string,
    ): Promise<ExtensionArtifactTransferResult>;
    createShare(
        input: ExtensionArtifactShareInput,
    ): Promise<ExtensionArtifactShareRecord>;
    getTransfer(transferId: string): Promise<ExtensionArtifactTransferRecord>;
    listShares(): Promise<readonly ExtensionArtifactShareRecord[]>;
    listTransfers(): Promise<readonly ExtensionArtifactTransferRecord[]>;
    revokeShare(shareId: string): Promise<ExtensionArtifactShareRevokeResult>;
    startTransfer(
        input: ExtensionArtifactTransferInput,
    ): Promise<ExtensionArtifactTransferResult>;
    waitForTransfer(
        transferId: string,
    ): Promise<ExtensionArtifactTransferRecord>;
}

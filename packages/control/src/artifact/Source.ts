import {
    createRemoteError,
    controlErrorCodes,
    type ArtifactPayloadDescriptor,
    type ArtifactShareInput,
    type ArtifactSourceDescriptor,
    type ArtifactTransferStartInput,
    type ArtifactViewImageInput,
    type WorkerArtifactApi,
} from "@portable-devshell/shared";
import type { ArtifactEventRecorder } from "./Api.js";
import type { ArtifactRecordStore } from "./RecordStore.js";

type ArtifactPayloadSourceInput = { handle: string } | { path: string; workspace: string };

export interface ArtifactSubServiceOptions {
    recordEvent: ArtifactEventRecorder;
    recordStore: ArtifactRecordStore;
    resolveEndpoint: (
        instance: string,
        authorityInstance?: string,
    ) => WorkerArtifactApi | undefined;
    resolveInstanceId?: (instanceName: string) => string | undefined;
    resolveInstanceName?: (instanceId: string) => string | undefined;
    terminalHistoryLimit: number;
}

const invalidTarget = (message: string) =>
    createRemoteError({ code: controlErrorCodes.invalidTarget, message, retryable: false });

export function requireArtifactEndpoint(
    resolveEndpoint: (
        instance: string,
        authorityInstance?: string,
    ) => WorkerArtifactApi | undefined,
    instance: string,
    authorityInstance: string,
): WorkerArtifactApi {
    const endpoint = resolveEndpoint(instance, authorityInstance);
    if (endpoint !== undefined) return endpoint;
    throw createRemoteError({
        code: controlErrorCodes.instanceNotFound,
        message: `Instance ${instance} was not found.`,
        retryable: false,
        details: { instance },
    });
}

export function readImagePayloadSourceInput(
    input: ArtifactViewImageInput,
): ArtifactPayloadSourceInput {
    return readPathOrHandle(input, "artifact_viewImage");
}

export function readSharePayloadSourceInput(input: ArtifactShareInput): ArtifactPayloadSourceInput {
    return readPathOrHandle(input, "artifact_share");
}

export function readTransferPayloadSourceInput(
    input: ArtifactTransferStartInput,
): ArtifactPayloadSourceInput {
    return readPathOrHandle(
        {
            handle: input.handle,
            path: input.sourcePath,
            workspace: "sourceWorkspace" in input ? input.sourceWorkspace : undefined,
        },
        "Artifact transfer",
        "sourcePath",
        "sourceWorkspace",
    );
}

export function readSourceInstance(instance: string | undefined, defaultInstance: string): string {
    const resolved = instance ?? defaultInstance;
    if (resolved.length === 0) throw invalidTarget("Artifact source instance is required.");
    return resolved;
}

export function validateTransferStart(input: ArtifactTransferStartInput): void {
    if (input.operation !== "start") {
        throw invalidTarget("Artifact transfer start requires operation=start.");
    }
    readTransferPayloadSourceInput(input);
    if (
        input.targetInstance.length === 0 ||
        input.targetPath.length === 0 ||
        input.targetWorkspace.length === 0
    ) {
        throw invalidTarget(
            "Artifact transfer requires targetInstance, targetPath, and targetWorkspace.",
        );
    }
}

export function sourceDescriptor(
    instance: string,
    input: ArtifactPayloadSourceInput,
    payload: ArtifactPayloadDescriptor,
): ArtifactSourceDescriptor {
    return {
        instance,
        ...(inputHasHandle(input)
            ? { handle: input.handle }
            : {
                  path: input.path,
                  ...(input.workspace === undefined ? {} : { workspace: input.workspace }),
              }),
        type: sourceTypeFromPayload(payload),
    };
}

export function sourceTypeFromPayload(
    payload: ArtifactPayloadDescriptor,
): "artifact" | "file" | "directory" {
    switch (payload.type) {
        case "stdout":
        case "stderr":
            return "artifact";
        case "file":
            return "file";
        case "directoryArchive":
            return "directory";
    }
}

function readPathOrHandle(
    input: { handle?: string; path?: string; workspace?: string },
    toolName: string,
    pathField = "path",
    workspaceField = "workspace",
): ArtifactPayloadSourceInput {
    const handle = input.handle;
    const path = input.path;
    if (typeof handle === "string" && handle.length > 0 && path === undefined) {
        return { handle };
    }
    if (typeof path === "string" && path.length > 0 && handle === undefined) {
        if (typeof input.workspace !== "string" || input.workspace.length === 0) {
            throw invalidTarget(`${toolName} ${pathField} requires ${workspaceField}.`);
        }
        return { path, workspace: input.workspace };
    }
    throw invalidTarget(`${toolName} requires exactly one of handle or ${pathField}.`);
}

function inputHasHandle(input: ArtifactPayloadSourceInput): input is { handle: string } {
    return "handle" in input;
}

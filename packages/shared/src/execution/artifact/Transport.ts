import {
    bindObjectPath,
    createObjectTransport,
    openObjectEventStream,
} from "../../client/Object.js";
import type { EventStreamPort } from "../../client/Stream.js";
import type { Endpoint } from "../../transport/endpoint/Endpoint.js";
import type { JsonValue } from "../../types/Json.js";
import type {
    ArtifactEvent,
    ArtifactEventType,
    ArtifactImageContent,
    ArtifactShareInput,
    ArtifactShareResult,
    ArtifactShareRevokeResult,
    ArtifactSnapshot,
    ArtifactTransferRecord,
    ArtifactTransferResult,
    ArtifactTransferStartInput,
    ArtifactViewImageInput,
    ArtifactViewImageResult,
} from "./Model.js";

export interface ArtifactTransport {
    cancelTransfer(transferId: string, signal?: AbortSignal): Promise<ArtifactTransferResult>;
    createShare(
        defaultInstance: string,
        input: ArtifactShareInput,
        signal?: AbortSignal,
    ): Promise<ArtifactShareResult>;
    getTransfer(transferId: string): Promise<ArtifactTransferRecord>;
    readImage(imageRef: string): Promise<ArtifactImageContent>;
    revokeShare(shareId: string, signal?: AbortSignal): Promise<ArtifactShareRevokeResult>;
    snapshot(): Promise<ArtifactSnapshot>;
    startTransfer(
        defaultInstance: string,
        input: ArtifactTransferStartInput,
        signal?: AbortSignal,
    ): Promise<ArtifactTransferResult>;
    subscribe(fromSeq: number): Promise<EventStreamPort<ArtifactEvent>>;
    viewImage(
        defaultInstance: string,
        input: ArtifactViewImageInput,
    ): Promise<ArtifactViewImageResult>;
}

export const createArtifactTransport = (endpoint: Endpoint): ArtifactTransport =>
    createObjectTransport<ArtifactTransport>(
        endpoint,
        "/extensions/artifact",
        {
            cancelTransfer: "transferId",
            readImage: "imageRef",
            snapshot: "none",
        },
        (obj) => ({
            createShare: (defaultInstance, input, signal) =>
                obj.invoke("share", { ...input, defaultInstance }, { signal }),
            getTransfer: (transferId) => obj.invoke("transferStatus", { transferId }),
            revokeShare: (shareId, signal) => obj.invoke("revoke", { shareId }, { signal }),
            startTransfer: (defaultInstance, input, signal) =>
                obj.invoke("transfer", { ...input, defaultInstance }, { signal }),
            subscribe: (fromSeq) =>
                openObjectEventStream(
                    bindObjectPath(endpoint, "/extensions/artifact/events"),
                    { fromSeq },
                    readArtifactEvent,
                ),
            viewImage: (defaultInstance, input) =>
                obj.invoke("viewImage", { ...input, defaultInstance }),
        }),
    );

function readArtifactEvent(value: JsonValue | undefined): ArtifactEvent {
    const event =
        typeof value === "object" && value !== null && !Array.isArray(value) ? value : undefined;
    if (
        event === undefined ||
        typeof event.at !== "string" ||
        typeof event.instance !== "string" ||
        typeof event.seq !== "number" ||
        typeof event.type !== "string"
    ) {
        throw new Error("Invalid artifact event.");
    }
    return {
        at: event.at,
        ...(event.data === undefined ? {} : { data: event.data }),
        instance: event.instance,
        seq: event.seq,
        type: event.type as ArtifactEventType,
    };
}

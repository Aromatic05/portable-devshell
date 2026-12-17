import { requirePort, type JsonValue } from "@portable-devshell/shared";
import { defineControlObject, ownerRead, ownerWrite, type ControlObjectSpec } from "../util/ControlObject.js";
import type { ArtifactRouteApi } from "./Api.js";
import {
    readArtifactImageRef,
    readArtifactShareInput,
    readArtifactSubscriptionFromSeq,
    readArtifactTransferStartInput,
    readArtifactViewImageInput,
    readDefaultInstance,
    readShareId,
    readTransferId,
} from "./route/Input.js";

export {
    createArtifactDirectoryArchive,
    extractArtifactDirectoryArchive,
    extractGzipDirectoryArchive,
} from "./Archive.js";

export function createArtifactControlObject(service?: ArtifactRouteApi): ControlObjectSpec {
    const artifact = () => requirePort(service, "Artifact service is not available.");
    return defineControlObject({
        objectId: "/artifacts",
        methods: {
            cancelTransfer: ownerWrite(async (input) => (await artifact().cancelTransfer(readTransferId(input))) as unknown as JsonValue),
            createShare: ownerWrite(async (input) => (await artifact().createShare(readArtifactShareInput(input), readDefaultInstance(input))) as unknown as JsonValue),
            getTransfer: ownerRead((input) => artifact().getTransfer(readTransferId(input)) as unknown as JsonValue),
            listShares: ownerRead(() => artifact().listShares() as unknown as JsonValue),
            listTransfers: ownerRead(() => artifact().listTransfers() as unknown as JsonValue),
            readImage: ownerRead(async (input) => (await artifact().readImage(readArtifactImageRef(input))) as unknown as JsonValue),
            revokeShare: ownerWrite(async (input) => (await artifact().revokeShare(readShareId(input))) as unknown as JsonValue),
            snapshot: ownerRead(() => artifact().snapshot() as unknown as JsonValue),
            startTransfer: ownerWrite(async (input) => (await artifact().startTransfer(readArtifactTransferStartInput(input), readDefaultInstance(input))) as unknown as JsonValue),
            viewImage: ownerRead(async (input) => (await artifact().viewImage(readArtifactViewImageInput(input), readDefaultInstance(input))) as unknown as JsonValue),
        },
        subscribe: async (stream, request, context) => {
            await artifact().subscribe(stream, readArtifactSubscriptionFromSeq(request.payload), context.signal);
        },
    });
}

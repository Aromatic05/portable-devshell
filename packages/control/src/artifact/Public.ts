import {
    requirePort,
    type JsonValue,
    ControlObject,
    type ControlObjectSpec,
} from "@portable-devshell/shared";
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
    return ControlObject.define({
        objectId: "/artifacts",
        methods: {
            cancelTransfer: ControlObject.ownerWrite(
                async (input) =>
                    (await artifact().cancelTransfer(
                        readTransferId(input),
                    )) as unknown as JsonValue,
            ),
            createShare: ControlObject.ownerWrite(
                async (input) =>
                    (await artifact().createShare(
                        readArtifactShareInput(input),
                        readDefaultInstance(input),
                    )) as unknown as JsonValue,
            ),
            getTransfer: ControlObject.ownerRead(
                (input) => artifact().getTransfer(readTransferId(input)) as unknown as JsonValue,
            ),
            listShares: ControlObject.ownerRead(
                () => artifact().listShares() as unknown as JsonValue,
            ),
            listTransfers: ControlObject.ownerRead(
                () => artifact().listTransfers() as unknown as JsonValue,
            ),
            readImage: ControlObject.ownerRead(
                async (input) =>
                    (await artifact().readImage(
                        readArtifactImageRef(input),
                    )) as unknown as JsonValue,
            ),
            revokeShare: ControlObject.ownerWrite(
                async (input) =>
                    (await artifact().revokeShare(readShareId(input))) as unknown as JsonValue,
            ),
            snapshot: ControlObject.ownerRead(() => artifact().snapshot() as unknown as JsonValue),
            startTransfer: ControlObject.ownerWrite(
                async (input) =>
                    (await artifact().startTransfer(
                        readArtifactTransferStartInput(input),
                        readDefaultInstance(input),
                    )) as unknown as JsonValue,
            ),
            viewImage: ControlObject.ownerRead(
                async (input) =>
                    (await artifact().viewImage(
                        readArtifactViewImageInput(input),
                        readDefaultInstance(input),
                    )) as unknown as JsonValue,
            ),
        },
        subscribe: async (stream, request, context) => {
            await artifact().subscribe(
                stream,
                readArtifactSubscriptionFromSeq(request.payload),
                context.signal,
            );
        },
    });
}

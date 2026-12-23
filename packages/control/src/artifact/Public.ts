import {
    artifactErrorCodes,
    createRemoteError,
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
        objectId: "/extensions/artifact",
        methods: {
            cancelTransfer: ControlObject.ownerWrite(
                async (input) =>
                    (await artifact().cancelTransfer(
                        readTransferId(input),
                    )) as unknown as JsonValue,
            ),
            share: ControlObject.ownerWrite(
                async (input) =>
                    (await artifact().createShare(
                        readArtifactShareInput(input),
                        readDefaultInstance(input),
                    )) as unknown as JsonValue,
            ),
            shareUrl: ControlObject.ownerRead((input) => {
                const shareId = readShareId(input);
                const share = artifact()
                    .listShares()
                    .find((item) => item.shareId === shareId);
                if (
                    share === undefined ||
                    share.state !== "active" ||
                    share.expiresAtMs <= Date.now() ||
                    (share.maxDownloads !== undefined &&
                        (share.downloadCount ?? 0) >= share.maxDownloads) ||
                    share.url.length === 0 ||
                    share.url === "[redacted]"
                ) {
                    throw createRemoteError({
                        code: artifactErrorCodes.shareNotFound,
                        message: `Artifact share ${shareId} is unavailable or no longer valid.`,
                        retryable: false,
                        details: { shareId },
                    });
                }
                return { shareId, url: share.url };
            }),
            shares: ControlObject.ownerRead(
                () =>
                    artifact()
                        .listShares()
                        .map((share) => ({ ...share, url: "[redacted]" })) as unknown as JsonValue,
            ),
            transferStatus: ControlObject.ownerRead(
                (input) => artifact().getTransfer(readTransferId(input)) as unknown as JsonValue,
            ),
            transfers: ControlObject.ownerRead(
                () => artifact().listTransfers() as unknown as JsonValue,
            ),
            readImage: ControlObject.ownerRead(
                async (input) =>
                    (await artifact().readImage(
                        readArtifactImageRef(input),
                    )) as unknown as JsonValue,
            ),
            revoke: ControlObject.ownerWrite(
                async (input) =>
                    (await artifact().revokeShare(readShareId(input))) as unknown as JsonValue,
            ),
            snapshot: ControlObject.ownerRead(() => {
                const snap = artifact().snapshot();
                return {
                    ...snap,
                    shares: snap.shares.map((share) => ({ ...share, url: "[redacted]" })),
                } as unknown as JsonValue;
            }),
            transfer: ControlObject.ownerWrite(
                async (input) =>
                    (await artifact().startTransfer(
                        readArtifactTransferStartInput(input),
                        readDefaultInstance(input),
                    )) as unknown as JsonValue,
            ),
            viewImage: ControlObject.ownerRead(
                async (input, context) =>
                    (await artifact().viewImage(
                        readArtifactViewImageInput(input),
                        readDefaultInstance(input),
                        context.signal,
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
        subscribePath: "/extensions/artifact/events",
    });
}

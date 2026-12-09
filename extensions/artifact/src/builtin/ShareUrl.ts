import type {
    ExtensionArtifactCapability,
    ExtensionArtifactShareRecord,
} from "@portable-devshell/extension/artifact";

export async function findShareUrl(
    artifacts: ExtensionArtifactCapability,
    shareId: string,
    visible: (record: ExtensionArtifactShareRecord) => boolean = () => true,
): Promise<{ shareId: string; url: string } | undefined> {
    const share = (await artifacts.listShares()).find(
        (record) => record.shareId === shareId && visible(record),
    );
    if (share === undefined || share.state !== "active" ||
        share.expiresAtMs <= Date.now() || share.url.length === 0 ||
        share.url === "[redacted]" ||
        (share.maxDownloads !== undefined && (share.downloadCount ?? 0) >= share.maxDownloads)) {
        return undefined;
    }
    return { shareId: share.shareId, url: share.url };
}

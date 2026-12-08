import {
    isArtifactTransferTerminal,
    type ArtifactShareResult,
    type ArtifactTransferRecord,
} from "@portable-devshell/shared";

import { formatBytes, formatDuration } from "../../presentation/Format.js";

export interface TuiComponentArtifactActivityDetailLine {
    disabled?: boolean;
    id: string;
    text: string;
    tone?: "accent" | "danger" | "muted" | "normal" | "success" | "warning";
}

export interface TuiComponentArtifactActivityView {
    detailLines: Array<string | TuiComponentArtifactActivityDetailLine>;
    summary: string;
}

export function buildArtifactActivityView(
    instance: string,
    shares: readonly ArtifactShareResult[],
    transfers: readonly ArtifactTransferRecord[],
    nowMs: number = Date.now(),
): TuiComponentArtifactActivityView {
    const allInstanceShares = shares
        .filter((share) => share.source.instance === instance)
        .sort((left, right) => {
            const leftActive = left.state === "active" ? 0 : 1;
            const rightActive = right.state === "active" ? 0 : 1;
            if (leftActive !== rightActive) {
                return leftActive - rightActive;
            }
            return right.expiresAtMs - left.expiresAtMs;
        });
    const allInstanceTransfers = transfers
        .filter(
            (transfer) =>
                transfer.source.instance === instance ||
                transfer.target.instance === instance,
        )
        .sort((left, right) => {
            const leftActive = isArtifactTransferTerminal(left.status) ? 1 : 0;
            const rightActive = isArtifactTransferTerminal(right.status)
                ? 1
                : 0;
            return leftActive - rightActive;
        });
    const instanceShares = allInstanceShares.slice(0, 3);
    const instanceTransfers = allInstanceTransfers.slice(0, 5);
    const activeShares = allInstanceShares.filter(
        (share) => share.state === "active",
    ).length;
    const activeTransfers = allInstanceTransfers.filter(
        (transfer) => !isArtifactTransferTerminal(transfer.status),
    ).length;
    const detailLines: Array<string | TuiComponentArtifactActivityDetailLine> =
        ["Artifact activity"];

    if (allInstanceShares.length === 0 && allInstanceTransfers.length === 0) {
        detailLines.push("No active or recent artifact activity.");
    }

    for (const share of instanceShares) {
        const remainingSeconds = Math.max(
            0,
            Math.ceil((share.expiresAtMs - nowMs) / 1000),
        );
        const downloadsPart =
            share.maxDownloads !== undefined
                ? `  downloads=${share.downloadCount ?? 0}/${share.maxDownloads}`
                : (share.downloadCount ?? 0) > 0
                  ? `  downloads=${share.downloadCount}`
                  : "";
        detailLines.push(
            `share ${shortId(share.shareId)}  ${share.downloadName}  ${share.state}  expires=${formatDuration(remainingSeconds)}${downloadsPart}  source=${artifactSourceLabel(share.source)}`,
        );
        if (share.state === "active") {
            if (share.url.length > 0) {
                detailLines.push(`  url=${share.url}`);
            }
            detailLines.push({
                id: `button:artifact-revoke:${share.shareId}`,
                text: `[ Revoke share ${shortId(share.shareId)} ]`,
                tone: "warning",
            });
        }
    }
    if (allInstanceShares.length > instanceShares.length) {
        detailLines.push(
            `... and ${allInstanceShares.length - instanceShares.length} more share(s)`,
        );
    }

    for (const transfer of instanceTransfers) {
        const total = transfer.totalBytes;
        const progress =
            total === undefined
                ? formatBytes(transfer.transferredBytes)
                : `${formatBytes(transfer.transferredBytes)} / ${formatBytes(total)}`;
        detailLines.push(
            `transfer ${shortId(transfer.transferId)}  source=${artifactSourceLabel(transfer.source)} -> target=${artifactTargetLabel(transfer.target)}  ${transfer.status}  ${progress}`,
        );
        if (
            !isArtifactTransferTerminal(transfer.status) &&
            transfer.status !== "cancelling"
        ) {
            detailLines.push({
                id: `button:artifact-cancel:${transfer.transferId}`,
                text: `[ Cancel transfer ${shortId(transfer.transferId)} ]`,
                tone: "warning",
            });
        }
    }
    if (allInstanceTransfers.length > instanceTransfers.length) {
        detailLines.push(
            `... and ${allInstanceTransfers.length - instanceTransfers.length} more transfer(s)`,
        );
    }

    return {
        detailLines,
        summary: `artifacts shares=${allInstanceShares.length} transfers=${allInstanceTransfers.length} active=${activeShares + activeTransfers}`,
    };
}

function shortId(value: string): string {
    return value.length <= 8 ? value : value.slice(0, 8);
}

function artifactSourceLabel(source: ArtifactShareResult["source"]): string {
    if (source.handle !== undefined) {
        return `${source.instance} handle=${shortId(source.handle)}`;
    }
    return `${source.instance} workspace=${source.workspace ?? "-"} path=${source.path ?? "-"}`;
}

function artifactTargetLabel(target: ArtifactTransferRecord["target"]): string {
    return `${target.instance} workspace=${target.workspace ?? "-"} path=${target.path}`;
}

import type { InstanceListEntry } from "@portable-devshell/shared";

export function renderInstanceList(
    instances: readonly InstanceListEntry[],
): string {
    if (instances.length === 0) {
        return "no instances\n";
    }

    return `${instances.map((instance) => `${instance.name}\t${instance.snapshot.status}\tready=${instance.snapshot.ready}`).join("\n")}\n`;
}

import type { InstanceSnapshot } from "@portable-devshell/shared";

export function renderInstanceSnapshot(
    snapshot: InstanceSnapshot,
): string {
    const lines = [
        `instance: ${snapshot.name}`,
        `status: ${snapshot.status}`,
        `ready: ${snapshot.ready}`,
        `daemonState: ${snapshot.daemonState}`,
        `connectionState: ${snapshot.connectionState}`,
        `lastSeq: ${snapshot.lastSeq}`,
    ];

    if (
        snapshot.lastErrorCode !== undefined ||
        snapshot.lastErrorMessage !== undefined
    ) {
        lines.push(`lastErrorCode: ${snapshot.lastErrorCode ?? "-"}`);
        lines.push(`lastErrorMessage: ${snapshot.lastErrorMessage ?? "-"}`);
    }

    if (snapshot.reverse !== undefined) {
        lines.push(`management: ${snapshot.reverse.managementMode}`);
        lines.push(`reverseEnrollment: ${snapshot.reverse.enrollmentState}`);
        lines.push(`reverseAvailability: ${snapshot.reverse.availability}`);
        lines.push(`reverseTransport: ${snapshot.reverse.transport ?? "-"}`);
        if (snapshot.reverse.linkMode !== undefined) {
            const details = [
                snapshot.reverse.endpointScope,
                snapshot.reverse.rttMs === undefined
                    ? undefined
                    : `${snapshot.reverse.rttMs}ms`,
            ].filter((part): part is string => part !== undefined);
            lines.push(
                details.length > 0
                    ? `reverseLink: ${snapshot.reverse.linkMode} (${details.join(", ")})`
                    : `reverseLink: ${snapshot.reverse.linkMode}`,
            );
        }
        lines.push(`reverseGeneration: ${snapshot.reverse.generation ?? "-"}`);
        lines.push(`reverseLastSeen: ${snapshot.reverse.lastSeenAt ?? "-"}`);
        if (snapshot.reverse.lastErrorCode !== undefined) {
            lines.push(
                `reverseLastErrorCode: ${snapshot.reverse.lastErrorCode}`,
            );
            lines.push(
                `reverseLastErrorMessage: ${snapshot.reverse.lastErrorMessage ?? "-"}`,
            );
        }
    }

    return `${lines.join("\n")}\n`;
}

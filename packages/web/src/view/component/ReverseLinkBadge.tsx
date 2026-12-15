import type {
    ReverseDirectProbeSummary,
    ReverseInstanceStatus,
    ReverseLinkMode,
} from "@portable-devshell/shared";

export function reverseLinkModeLabel(linkMode: ReverseLinkMode): string {
    if (linkMode === "direct") return "Direct";
    if (linkMode === "p2p") return "P2P";
    return "Relay";
}

export function formatReverseLinkLabel(
    reverse: ReverseInstanceStatus,
    options?: { includeRtt?: boolean },
): string | undefined {
    if (reverse.linkMode === undefined) return undefined;
    const mode = reverseLinkModeLabel(reverse.linkMode);
    const scoped =
        reverse.endpointScope === undefined
            ? mode
            : `${mode} (${reverse.endpointScope})`;
    if (options?.includeRtt !== false && reverse.rttMs !== undefined) {
        return `${scoped} · ${reverse.rttMs}ms`;
    }
    return scoped;
}

export function formatReverseLinkTitle(
    reverse: ReverseInstanceStatus,
): string | undefined {
    if (reverse.linkMode === undefined) return undefined;
    const parts = [
        `Worker → Control via ${reverseLinkModeLabel(reverse.linkMode)}${reverse.endpointScope === undefined ? "" : ` (${reverse.endpointScope})`}`,
    ];
    if (reverse.directEndpoint !== undefined) parts.push(reverse.directEndpoint);
    if (reverse.transport !== undefined) parts.push(reverse.transport);
    if (reverse.rttMs !== undefined) parts.push(`${reverse.rttMs}ms`);
    return parts.join(" · ");
}

export function ReverseLinkBadge({
    includeRtt = true,
    reverse,
}: {
    includeRtt?: boolean;
    reverse?: ReverseInstanceStatus;
}) {
    if (reverse?.linkMode === undefined) return null;
    const label = formatReverseLinkLabel(reverse, { includeRtt });
    if (label === undefined) return null;
    return (
        <span
            className={`reverse-link-pill ${reverse.linkMode}`}
            title={formatReverseLinkTitle(reverse)}
        >
            {label}
        </span>
    );
}

export function ReverseDirectProbeDetails({
    probe,
}: {
    probe?: ReverseDirectProbeSummary;
}) {
    if (probe === undefined) return null;
    return (
        <details className="hint">
            <summary>
                Direct probe: {probe.outcome}
                {probe.reason === undefined ? "" : ` — ${probe.reason}`}
            </summary>
            {probe.candidates !== undefined && probe.candidates.length > 0 ? (
                <ul>
                    {probe.candidates.map((candidate, index) => (
                        <li key={`${candidate.endpoint}-${index}`}>
                            <code>{candidate.endpoint}</code> ({candidate.scope}):{" "}
                            {candidate.outcome}
                            {candidate.stage === undefined
                                ? ""
                                : ` [${candidate.stage}]`}
                            {candidate.rttMs === undefined
                                ? ""
                                : ` ${candidate.rttMs}ms`}
                            {candidate.error === undefined
                                ? ""
                                : ` — ${candidate.error}`}
                        </li>
                    ))}
                </ul>
            ) : null}
        </details>
    );
}

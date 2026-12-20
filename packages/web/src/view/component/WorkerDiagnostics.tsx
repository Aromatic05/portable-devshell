import type { OperationalOverviewWorker } from "@portable-devshell/shared";

export interface WorkerPresentation {
    capabilities: { label: string; value: string }[];
    distribution: string;
    packageManager: string;
    platform: string;
    protocol: string;
    shell: string;
    version: string;
}

export function presentWorker(
    worker: OperationalOverviewWorker | undefined,
): WorkerPresentation | undefined {
    if (worker === undefined) return undefined;
    const distribution = worker.platform.distribution;
    const shell = worker.platform.shell;
    return {
        capabilities: [
            {
                label: "Tools",
                value: worker.capabilities.tools ? "available" : "unavailable",
            },
            {
                label: "Streaming",
                value: worker.capabilities.streaming ? "available" : "unavailable",
            },
            {
                label: "Cancel",
                value: worker.capabilities.cancel ? "available" : "unavailable",
            },
        ],
        distribution:
            distribution === undefined
                ? "Unavailable"
                : `${distribution.name} ${distribution.version ?? ""}`.trim(),
        packageManager: worker.platform.packageManager ?? "Unavailable",
        platform: `${worker.platform.os} / ${worker.platform.arch}`,
        protocol: String(worker.protocolVersion),
        shell:
            shell === undefined
                ? "Unavailable"
                : `${shell.kind} ${shell.version} (${shell.executable})`,
        version: worker.version,
    };
}

export function WorkerSummary({ worker }: { worker: OperationalOverviewWorker | undefined }) {
    const presentation = presentWorker(worker);
    return presentation === undefined ? (
        <span>Worker: handshake details unknown</span>
    ) : (
        <span>
            Worker {presentation.version} · protocol {presentation.protocol} ·{" "}
            {presentation.platform}
        </span>
    );
}

export function WorkerDiagnostics({ worker }: { worker: OperationalOverviewWorker | undefined }) {
    const presentation = presentWorker(worker);
    if (presentation === undefined) {
        return (
            <section className="worker-diagnostics">
                <h4>Worker diagnostics</h4>
                <p className="empty">
                    Worker handshake details are unavailable; connection status is shown separately.
                </p>
            </section>
        );
    }
    return (
        <section className="worker-diagnostics">
            <details className="instance-disclosure">
                <summary className="instance-disclosure-summary">
                    <span className="instance-disclosure-title">
                        <h4>Worker diagnostics</h4>
                        <span className="hint">
                            v{presentation.version} · {presentation.platform}
                            {presentation.distribution === "Unavailable"
                                ? ""
                                : ` · ${presentation.distribution}`}
                        </span>
                    </span>
                </summary>
                <div className="instance-disclosure-body">
                    <dl className="diagnostic-list">
                        <Diagnostic label="Version" value={presentation.version} />
                        <Diagnostic label="Protocol" value={presentation.protocol} />
                        <Diagnostic label="OS / architecture" value={presentation.platform} />
                        <Diagnostic label="Distribution" value={presentation.distribution} />
                        <Diagnostic label="Package manager" value={presentation.packageManager} />
                        <Diagnostic label="Shell" value={presentation.shell} />
                        {presentation.capabilities.map((capability) => (
                            <Diagnostic
                                key={capability.label}
                                label={capability.label}
                                value={capability.value}
                            />
                        ))}
                    </dl>
                </div>
            </details>
        </section>
    );
}

function Diagnostic({ label, value }: { label: string; value: string }) {
    return (
        <div>
            <dt>{label}</dt>
            <dd>{value}</dd>
        </div>
    );
}

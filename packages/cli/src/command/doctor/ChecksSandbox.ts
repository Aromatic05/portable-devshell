import { spawnSync } from "node:child_process";

import type {
    ConfigView,
    DoctorCheck,
    SandboxProbeReport,
} from "@portable-devshell/shared";

export interface SandboxCheckOptions {
    config?: ConfigView;
    instanceFilter?: string;
    probeOverride?: SandboxProbeReport;
    workerBinaryPath?: string;
}

export function runSandboxChecks(options: SandboxCheckOptions): DoctorCheck[] {
    const checks: DoctorCheck[] = [];
    const probe =
        options.probeOverride ??
        (options.workerBinaryPath === undefined
            ? undefined
            : probeLocalHostSandbox(options.workerBinaryPath));

    if (probe === undefined) {
        checks.push({
            hint: "Ensure devshell-worker is installed and supports `probe-sandbox` (v1.2+).",
            id: "sandbox.host_capability",
            section: "sandbox",
            severity: "skip",
            summary:
                "Skipped host OS sandbox probe (devshell-worker unavailable or outdated)",
        });
        return checks;
    }

    checks.push(evaluateHostSandboxProbe(probe));

    if (options.config !== undefined) {
        checks.push(
            ...evaluateConfiguredSandboxes(
                options.config,
                probe,
                options.instanceFilter,
            ),
        );
    }

    return checks;
}

export function probeLocalHostSandbox(
    workerBinaryPath: string,
): SandboxProbeReport | undefined {
    const result = spawnSync(workerBinaryPath, ["probe-sandbox"], {
        encoding: "utf8",
        timeout: 5000,
        windowsHide: true,
    });
    if (result.error !== undefined || result.status !== 0) return undefined;
    try {
        const parsed = JSON.parse(result.stdout) as Partial<SandboxProbeReport>;
        if (
            typeof parsed.os !== "string" ||
            typeof parsed.arch !== "string" ||
            parsed.landlock === undefined ||
            parsed.seatbelt === undefined ||
            parsed.bubblewrap === undefined
        ) {
            return undefined;
        }
        return parsed as SandboxProbeReport;
    } catch {
        return undefined;
    }
}

export function evaluateHostSandboxProbe(probe: SandboxProbeReport): DoctorCheck {
    if (probe.os === "linux") {
        if (probe.landlock.supported) {
            const abi = probe.landlock.abiVersion ?? 1;
            const netNote = probe.landlock.networkTcpSupported
                ? "TCP-only network rules supported (UDP/QUIC unrestricted)"
                : "network restriction unavailable (requires kernel 6.7+ / ABI v4+)";
            return {
                detail: {
                    abiVersion: abi,
                    bubblewrapAvailable: probe.bubblewrap.available,
                    ...(probe.kernelRelease === undefined
                        ? {}
                        : { kernelRelease: probe.kernelRelease }),
                    networkTcpSupported: probe.landlock.networkTcpSupported,
                    os: probe.os,
                    recommendedDriver: probe.recommendedDriver ?? "landlock",
                },
                id: "sandbox.host_capability",
                section: "sandbox",
                severity: "pass",
                summary: `Linux Landlock ABI v${abi} available (${netNote})`,
            };
        }

        return {
            detail: {
                bubblewrapAvailable: probe.bubblewrap.available,
                ...(probe.kernelRelease === undefined
                    ? {}
                    : { kernelRelease: probe.kernelRelease }),
                os: probe.os,
            },
            hint: probe.bubblewrap.available
                ? "Kernel Landlock is unavailable; use `execution.sandbox.name = \"bubblewrap\"` or upgrade to Linux 5.13+."
                : "Enable Linux Landlock (kernel 5.13+) or install bubblewrap (`bwrap`) for process-level sandboxing.",
            id: "sandbox.host_capability",
            section: "sandbox",
            severity: "warn",
            summary: `Linux Landlock is unavailable (${probe.landlock.reason ?? "unsupported kernel"})`,
        };
    }

    if (probe.os === "macos") {
        if (probe.seatbelt.supported) {
            return {
                detail: {
                    executable: probe.seatbelt.executable ?? "/usr/bin/sandbox-exec",
                    ...(probe.kernelRelease === undefined
                        ? {}
                        : { kernelRelease: probe.kernelRelease }),
                    os: probe.os,
                    recommendedDriver: "seatbelt",
                },
                id: "sandbox.host_capability",
                section: "sandbox",
                severity: "pass",
                summary: "macOS Seatbelt (/usr/bin/sandbox-exec) available",
            };
        }
        return {
            detail: { os: probe.os },
            id: "sandbox.host_capability",
            section: "sandbox",
            severity: "warn",
            summary: `macOS Seatbelt unavailable (${probe.seatbelt.reason ?? "missing sandbox-exec"})`,
        };
    }

    return {
        detail: {
            arch: probe.arch,
            os: probe.os,
        },
        hint: "Native Windows does not support built-in OS process sandboxing; run a Linux Worker inside WSL2 for Landlock isolation.",
        id: "sandbox.host_capability",
        section: "sandbox",
        severity: "warn",
        summary: `Built-in OS process sandbox is unavailable on ${probe.os}`,
    };
}

function evaluateConfiguredSandboxes(
    config: ConfigView,
    probe: SandboxProbeReport,
    instanceFilter?: string,
): DoctorCheck[] {
    const checks: DoctorCheck[] = [];
    for (const instance of config.instances) {
        if (instanceFilter !== undefined && instance.name !== instanceFilter) {
            continue;
        }
        if (instance.provider !== "local") continue;
        const sandbox = instance.execution?.sandbox;
        if (sandbox === undefined) continue;

        const name = sandbox.name;
        const compatible =
            (name === "auto" &&
                (probe.landlock.supported || probe.seatbelt.supported)) ||
            (name === "landlock" && probe.landlock.supported) ||
            (name === "seatbelt" && probe.seatbelt.supported) ||
            (name === "bubblewrap" && probe.bubblewrap.available);

        if (!["auto", "landlock", "seatbelt", "bubblewrap"].includes(name)) {
            checks.push({
                detail: { driver: name, instance: instance.name },
                id: `sandbox.instance.${instance.name}`,
                section: "sandbox",
                severity: "pass",
                summary: `Instance ${instance.name} uses custom sandbox provider "${name}"`,
            });
            continue;
        }

        if (compatible) {
            checks.push({
                detail: { driver: name, instance: instance.name },
                id: `sandbox.instance.${instance.name}`,
                section: "sandbox",
                severity: "pass",
                summary: `Instance ${instance.name} sandbox "${name}" is compatible with this host`,
            });
        } else {
            checks.push({
                detail: {
                    driver: name,
                    hostOs: probe.os,
                    instance: instance.name,
                },
                hint: `Update execution.sandbox on instance "${instance.name}" or run on a host supporting "${name}".`,
                id: `sandbox.instance.${instance.name}`,
                section: "sandbox",
                severity: "fail",
                summary: `Instance ${instance.name} configures sandbox "${name}", which is unsupported on this host (${probe.os})`,
            });
        }
    }
    return checks;
}

import { accessSync, constants as fsConstants, statSync } from "node:fs";
import { delimiter, join } from "node:path";

import {
    Errors,
    type AuthStatus,
    type ConfigView,
    type DoctorCheck,
    type DoctorSection,
    type ExtensionRuntimeRecord,
    type OperationalOverview,
} from "@portable-devshell/shared";

import type { CliClients } from "../../transport/Client.js";

export interface ControlCheckOptions {
    clients: CliClients;
    controlOnline: boolean;
    diskConfig?: ConfigView;
    fix?: boolean;
    instanceFilter?: string;
    quick: boolean;
    sections: readonly DoctorSection[];
}

export interface ControlCheckResult {
    checks: DoctorCheck[];
    onlineConfig?: ConfigView;
}

export async function runControlChecks(options: ControlCheckOptions): Promise<ControlCheckResult> {
    const checks: DoctorCheck[] = [];
    const want = new Set(options.sections);
    const needOnlineSection =
        want.has("control") ||
        want.has("network") ||
        want.has("instances") ||
        want.has("extensions");

    if (!needOnlineSection) return { checks };

    if (!options.controlOnline) {
        if (want.has("control")) {
            checks.push({
                hint: "Run `devshell start` to start the Control daemon.",
                id: "control.daemon",
                section: "control",
                severity: "warn",
                summary: "Control daemon is not running; skipped live runtime checks",
            });
        }
        for (const section of ["network", "instances", "extensions"] as const) {
            if (!want.has(section)) continue;
            checks.push({
                hint: "Start Control (`devshell start`) and re-run `devshell doctor`.",
                id: `${section}.control_offline`,
                section,
                severity: "skip",
                summary: `Skipped ${section} checks because Control is offline`,
            });
        }
        return { checks };
    }

    const [overview, config, extensions, authStatus, serverStatus, cleanupDebts] =
        await Promise.all([
            want.has("control") || want.has("instances")
                ? options.clients.overview.get().catch(() => undefined)
                : Promise.resolve(undefined),
            want.has("network") || want.has("instances") || want.has("sandbox")
                ? (options.clients.config.get() as Promise<ConfigView>).catch(() => undefined)
                : Promise.resolve(undefined),
            want.has("extensions")
                ? options.clients.extension.list().catch(() => undefined)
                : Promise.resolve(undefined),
            want.has("network")
                ? options.clients.mcp.status().catch(() => undefined)
                : Promise.resolve(undefined),
            want.has("control") && typeof options.clients.server?.status === "function"
                ? options.clients.server.status().catch(() => undefined)
                : Promise.resolve(undefined),
            want.has("instances") &&
            typeof options.clients.instance?.listCleanupDebts === "function"
                ? options.clients.instance.listCleanupDebts().catch(() => undefined)
                : Promise.resolve(undefined),
        ]);

    const effectiveConfig = config ?? options.diskConfig;

    if (want.has("control")) {
        checks.push(buildControlDaemonCheck(overview));
        const staleCheck = buildRuntimeStaleCheck(serverStatus);
        if (staleCheck !== undefined) checks.push(staleCheck);
    }

    if (want.has("network")) {
        checks.push(...buildNetworkChecks(effectiveConfig, authStatus));
    }

    if (want.has("instances")) {
        checks.push(
            ...buildInstanceChecks(
                overview,
                effectiveConfig,
                options.instanceFilter,
                options.quick,
            ),
        );
        const debtCheck = await buildCleanupDebtCheck(
            options.clients,
            cleanupDebts,
            options.instanceFilter,
            options.fix === true,
        );
        if (debtCheck !== undefined) checks.push(debtCheck);
    }

    if (want.has("extensions")) {
        checks.push(...buildExtensionChecks(extensions));
    }

    return {
        checks,
        ...(config === undefined ? {} : { onlineConfig: config }),
    };
}

function buildControlDaemonCheck(overview: OperationalOverview | undefined): DoctorCheck {
    if (overview === undefined) {
        return {
            id: "control.daemon",
            section: "control",
            severity: "pass",
            summary: "Control daemon IPC reachable",
        };
    }

    const severity =
        overview.health === "critical" ? "fail" : overview.health === "attention" ? "warn" : "pass";
    return {
        detail: {
            alertCount: overview.alerts.length,
            health: overview.health,
            pendingApprovals: overview.counts.pendingApprovals,
            pid: overview.controller.pid,
            uptimeSeconds: overview.controller.uptimeSeconds,
        },
        ...(severity === "pass"
            ? {}
            : { hint: "Run `devshell overview` to inspect active operational alerts." }),
        id: "control.daemon",
        section: "control",
        severity,
        summary: `Control daemon running (pid ${overview.controller.pid}, health=${overview.health}, alerts=${overview.alerts.length})`,
    };
}

function buildRuntimeStaleCheck(
    status: { runtimeStale?: boolean } | undefined,
): DoctorCheck | undefined {
    if (status?.runtimeStale !== true) return undefined;
    return {
        detail: { runtimeStale: true },
        hint: "Run `devshell restart` to reload Control with the updated runtime build.",
        id: "control.runtime_stale",
        section: "control",
        severity: "warn",
        summary: "Control daemon runtime is stale (updated on disk since startup)",
    };
}

async function buildCleanupDebtCheck(
    clients: CliClients,
    debts: readonly Record<string, string>[] | undefined,
    instanceFilter: string | undefined,
    fix: boolean,
): Promise<DoctorCheck | undefined> {
    if (debts === undefined) return undefined;
    const filtered = debts.filter(
        (debt) => instanceFilter === undefined || debt.instance === instanceFilter,
    );
    if (filtered.length === 0) return undefined;
    const instances = [
        ...new Set(
            filtered
                .map((debt) => debt.instance)
                .filter((name): name is string => typeof name === "string" && name.length > 0),
        ),
    ];

    if (fix && typeof clients.instance?.retryCleanupDebt === "function") {
        let remaining: readonly Record<string, string>[] | undefined;
        const retryErrors: Array<{ instance: string; message: string }> = [];
        for (const name of instances) {
            try {
                remaining = await clients.instance.retryCleanupDebt(name);
            } catch (error) {
                retryErrors.push({ instance: name, message: Errors.message(error) });
            }
        }
        const postDebts = (
            retryErrors.length > 0 || remaining === undefined
                ? await clients.instance.listCleanupDebts().catch(() => filtered)
                : remaining
        ).filter((debt) => instanceFilter === undefined || debt.instance === instanceFilter);
        const remainingInstances = [
            ...new Set(
                postDebts
                    .map((debt) => debt.instance)
                    .filter((name): name is string => typeof name === "string" && name.length > 0),
            ),
        ];
        const remainingSuffix =
            remainingInstances.length > 0 ? `: ${remainingInstances.join(", ")}` : "";
        return {
            detail: {
                debtCount: filtered.length,
                instances,
                remainingCount: postDebts.length,
                ...(retryErrors.length === 0 ? {} : { retryErrors }),
            },
            fixable: true,
            fixed: postDebts.length < filtered.length,
            ...(postDebts.length === 0
                ? {}
                : {
                      hint: "Run `devshell instance cleanup list` to inspect remaining cleanup debts.",
                  }),
            id: "instances.cleanup_debts",
            section: "instances",
            severity: postDebts.length === 0 && retryErrors.length === 0 ? "pass" : "warn",
            summary:
                postDebts.length === 0 && retryErrors.length === 0
                    ? `Cleared ${filtered.length} instance cleanup debt(s) via retry`
                    : `Retried cleanup debts (${postDebts.length}/${filtered.length} still pending${remainingSuffix})`,
        };
    }

    return {
        detail: { debtCount: filtered.length, instances },
        fixable: true,
        hint: "Run `devshell doctor --fix` or `devshell instance cleanup retry <instance>` to clear pending cleanup debts.",
        id: "instances.cleanup_debts",
        section: "instances",
        severity: "warn",
        summary: `Found ${filtered.length} pending instance cleanup debt(s) (${instances.join(", ")})`,
    };
}

function buildNetworkChecks(
    config: ConfigView | undefined,
    authStatus: AuthStatus | undefined,
): DoctorCheck[] {
    const checks: DoctorCheck[] = [];
    if (config === undefined) {
        checks.push({
            id: "network.config",
            section: "network",
            severity: "skip",
            summary: "Could not read Control network configuration",
        });
        return checks;
    }

    const networkMode = config.network?.mode ?? "legacy";
    checks.push({
        detail: {
            listenHost: config.mcp.listenHost,
            listenPort: config.mcp.listenPort,
            mcpEnabled: config.mcp.enabled,
            networkMode,
            publicBaseUrlConfigured: config.mcp.publicBaseUrl !== undefined,
        },
        id: "network.mode",
        section: "network",
        severity: "pass",
        summary: `Network mode=${networkMode}, MCP HTTP ${config.mcp.enabled ? `listening on ${config.mcp.listenHost}:${config.mcp.listenPort}` : "disabled"}`,
    });

    if (
        config.mcp.publicBaseUrl !== undefined &&
        config.mcp.publicBaseUrl.startsWith("http://") &&
        !isLoopbackUrl(config.mcp.publicBaseUrl)
    ) {
        checks.push({
            detail: { publicBaseUrl: config.mcp.publicBaseUrl },
            hint: "Use an HTTPS publicBaseUrl (via TLS reverse proxy or Cloudflare Tunnel) for non-loopback MCP exposure.",
            id: "network.public_tls",
            section: "network",
            severity: "warn",
            summary: `Non-loopback publicBaseUrl uses plain HTTP (${config.mcp.publicBaseUrl})`,
        });
    }

    if (authStatus !== undefined) {
        const ready = authStatus.oauthReady !== false;
        checks.push({
            detail: {
                approvalMode: config.mcp.oauth2.approval,
                oauthReady: ready,
                running: authStatus.running,
            },
            ...(!ready ? { hint: "Run `devshell oauth status` to inspect OAuth readiness." } : {}),
            id: "network.oauth",
            section: "network",
            severity: ready ? "pass" : "warn",
            summary: ready
                ? `OAuth ready (approval=${config.mcp.oauth2.approval})`
                : `OAuth not ready (${authStatus.reason ?? "check oauth status"})`,
        });
    }

    return checks;
}

function buildInstanceChecks(
    overview: OperationalOverview | undefined,
    config: ConfigView | undefined,
    instanceFilter: string | undefined,
    quick: boolean,
): DoctorCheck[] {
    const checks: DoctorCheck[] = [];
    if (overview === undefined) {
        checks.push({
            id: "instances.list",
            section: "instances",
            severity: "skip",
            summary: "Could not fetch instance overview from Control",
        });
        return checks;
    }

    const targets = overview.instances.filter(
        (item) => instanceFilter === undefined || item.name === instanceFilter,
    );

    if (targets.length === 0) {
        checks.push({
            hint:
                instanceFilter === undefined
                    ? "Run `devshell init` or `devshell instance create` to create an instance."
                    : `Check available instances with \`devshell instance list\`.`,
            id: "instances.empty",
            section: "instances",
            severity: instanceFilter === undefined ? "warn" : "fail",
            summary:
                instanceFilter === undefined
                    ? "No instances configured"
                    : `Instance "${instanceFilter}" was not found`,
        });
        return checks;
    }

    const checkedProviders = new Set<string>();
    const inspected = quick ? targets.slice(0, 3) : targets;
    for (const item of inspected) {
        const snapshot = item.snapshot;
        const enabled = config?.instances.find((cfg) => cfg.name === item.name)?.enabled ?? true;
        if (!enabled) {
            checks.push({
                detail: { enabled: false, provider: item.provider },
                id: `instances.${item.name}`,
                section: "instances",
                severity: "skip",
                summary: `Instance ${item.name} (${item.provider}) is disabled`,
            });
            continue;
        }

        const reverse = snapshot.reverse;
        const linkSummary =
            reverse === undefined
                ? ""
                : `, link=${reverse.linkMode ?? "relay"}${reverse.directEndpoint === undefined ? "" : ` (${reverse.directEndpoint})`}`;

        const severity = snapshot.ready ? (item.pendingApprovals > 0 ? "warn" : "pass") : "fail";

        checks.push({
            detail: {
                connectionState: snapshot.connectionState,
                daemonState: snapshot.daemonState,
                pendingApprovals: item.pendingApprovals,
                provider: item.provider,
                ready: snapshot.ready,
                ...(reverse?.linkMode === undefined ? {} : { reverseLinkMode: reverse.linkMode }),
            },
            ...(snapshot.ready
                ? item.pendingApprovals > 0
                    ? {
                          hint: `Run \`devshell approval list ${item.name}\` to review pending approvals.`,
                      }
                    : {}
                : {
                      hint: `Run \`devshell instance status ${item.name}\` or \`devshell instance logs ${item.name}\` to inspect failure details.`,
                  }),
            id: `instances.${item.name}`,
            section: "instances",
            severity,
            summary: `Instance ${item.name} (${item.provider}): ${snapshot.ready ? "ready" : `not ready (${snapshot.daemonState}/${snapshot.connectionState})`}${linkSummary}`,
        });

        if (
            !quick &&
            ["ssh", "docker", "podman"].includes(item.provider) &&
            !checkedProviders.has(item.provider)
        ) {
            checkedProviders.add(item.provider);
            const available = isCommandAvailable(item.provider);
            checks.push({
                detail: { command: item.provider },
                ...(available
                    ? {}
                    : {
                          hint: `Install \`${item.provider}\` and ensure it is in PATH.`,
                      }),
                id: `instances.provider.${item.provider}`,
                section: "instances",
                severity: available ? "pass" : "fail",
                summary: available
                    ? `Provider CLI \`${item.provider}\` is available`
                    : `Provider CLI \`${item.provider}\` is missing from PATH`,
            });
        }
    }

    if (quick && targets.length > inspected.length) {
        const omitted = targets.length - inspected.length;
        checks.push({
            detail: {
                inspected: inspected.length,
                omitted,
                total: targets.length,
            },
            hint: "Re-run `devshell doctor` without `--quick` to inspect all instances.",
            id: "instances.quick_truncated",
            section: "instances",
            severity: "skip",
            summary: `Quick mode inspected ${inspected.length} of ${targets.length} instances (${omitted} omitted)`,
        });
    }

    return checks;
}

function buildExtensionChecks(
    extensions: readonly ExtensionRuntimeRecord[] | undefined,
): DoctorCheck[] {
    const checks: DoctorCheck[] = [];
    if (extensions === undefined) {
        checks.push({
            id: "extensions.list",
            section: "extensions",
            severity: "skip",
            summary: "Could not read Extension runtime snapshot from Control",
        });
        return checks;
    }

    const failed = extensions.filter((ext) => ext.state === "failed");
    const active = extensions.filter((ext) => ext.state === "active");
    const disabled = extensions.filter((ext) => ext.state === "disabled");

    if (failed.length > 0) {
        for (const ext of failed) {
            checks.push({
                detail: {
                    extensionId: ext.id,
                    state: ext.state,
                },
                hint: `Run \`devshell extension inspect ${ext.id}\` to diagnose dependency or startup errors.`,
                id: `extensions.failed.${ext.id}`,
                section: "extensions",
                severity: "fail",
                summary: `Extension "${ext.id}" failed: ${ext.failure?.message ?? "unknown failure"}`,
            });
        }
    } else {
        checks.push({
            detail: {
                active: active.length,
                disabled: disabled.length,
                total: extensions.length,
            },
            id: "extensions.health",
            section: "extensions",
            severity: "pass",
            summary: `Extensions healthy (${active.length} active, ${disabled.length} disabled, 0 failed)`,
        });
    }

    const hasBrowser = active.some((ext) => ext.id === "browser");
    if (hasBrowser) {
        const browserBin = ["google-chrome", "chromium", "chromium-browser", "microsoft-edge"].find(
            (bin) => isCommandAvailable(bin),
        );
        checks.push({
            ...(browserBin === undefined ? {} : { detail: { binary: browserBin } }),
            ...(browserBin === undefined
                ? {
                      hint: "Install Chromium/Chrome or configure an explicit browser executable for the browser extension.",
                  }
                : {}),
            id: "extensions.browser_runtime",
            section: "extensions",
            severity: browserBin === undefined ? "warn" : "pass",
            summary:
                browserBin === undefined
                    ? "Browser extension is active, but no Chromium/Chrome binary was detected in PATH"
                    : `Browser extension runtime candidate found (${browserBin})`,
        });
    }

    const hasComputer = active.some((ext) => ext.id === "computer");
    if (hasComputer && process.platform === "linux") {
        const hasDisplay = Boolean(process.env.DISPLAY) || Boolean(process.env.WAYLAND_DISPLAY);
        checks.push({
            detail: {
                display: Boolean(process.env.DISPLAY),
                waylandDisplay: Boolean(process.env.WAYLAND_DISPLAY),
            },
            ...(hasDisplay
                ? {}
                : {
                      hint: "Run the worker inside an active X11 or Wayland desktop session for Computer Use.",
                  }),
            id: "extensions.computer_runtime",
            section: "extensions",
            severity: hasDisplay ? "pass" : "warn",
            summary: hasDisplay
                ? "Computer Use display environment detected (X11/Wayland)"
                : "Computer Use extension is active, but neither DISPLAY nor WAYLAND_DISPLAY is set in this shell",
        });
    }

    return checks;
}

function isCommandAvailable(command: string): boolean {
    const pathVar = process.env.PATH ?? "";
    const extensions =
        process.platform === "win32"
            ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM")
                  .split(";")
                  .filter((ext) => ext.length > 0)
            : [""];
    for (const dir of pathVar.split(delimiter)) {
        if (dir.length === 0) continue;
        for (const ext of extensions) {
            const candidate = join(dir, `${command}${ext}`);
            try {
                const info = statSync(candidate);
                if (!info.isFile()) continue;
                accessSync(
                    candidate,
                    process.platform === "win32" ? fsConstants.F_OK : fsConstants.X_OK,
                );
                return true;
            } catch {
                // Try next PATH entry.
            }
        }
    }
    return false;
}

function isLoopbackUrl(raw: string): boolean {
    try {
        const parsed = new URL(raw);
        return (
            parsed.hostname === "127.0.0.1" ||
            parsed.hostname === "localhost" ||
            parsed.hostname === "::1" ||
            parsed.hostname === "[::1]"
        );
    } catch {
        return false;
    }
}

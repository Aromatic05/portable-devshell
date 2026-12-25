import {
    createRemoteError,
    controlErrorCodes,
    generateOAuth2ApprovalToken,
    type ConfigMcpPatch,
    type ConfigView,
    type DoctorCheck,
    type DoctorSummary,
    type InstanceCreateDraft,
    type InstanceSnapshot,
} from "@portable-devshell/shared";

import type { CliDispatchContext } from "./Dispatch.js";
import { resolveWorkerBinaryPath } from "./doctor/ChecksHost.js";
import { probeLocalHostSandbox } from "./doctor/ChecksSandbox.js";
import { runDoctorReport } from "./doctor/Command.js";
import {
    buildClientSnippet,
    renderClientSnippet,
    type ClientSnippet,
} from "./init/ClientSnippet.js";
import type { InitClientKind, InitPreset } from "./init/Parse.js";
import type { CliParsedCommand } from "./Parse.js";
import { readCommandLine } from "./Input.js";

const defaultInitialInstanceName = "local-pc";

interface CliInitResult {
    approval: "token" | "tui";
    approvalToken?: string;
    clientSnippet?: ClientSnippet;
    controlRunning: boolean;
    doctor?: DoctorSummary;
    doctorAlerts?: readonly Pick<DoctorCheck, "hint" | "id" | "severity" | "summary">[];
    endpoint?: string;
    instance: string;
    instanceCreated: boolean;
    instanceEnabled: boolean;
    instanceReady: boolean;
    mcpEnabled: boolean;
    preset?: InitPreset;
    sandboxEnabled?: boolean;
    sandboxNote?: string;
    webUrl?: string;
}

export async function executeInit(
    command: CliParsedCommand,
    context: CliDispatchContext,
): Promise<boolean> {
    if (command.kind !== "init") return false;

    if (!context.controlNegotiated) {
        await (await context.lifecycle()).start();
        await context.clients.reconnect?.();
        await context.negotiate();
    }

    let approvalToken: string | undefined;
    let instanceCreated = false;
    let config = await readConfig(context);
    const freshLike =
        config.instances.length === 0 &&
        config.mcp.oauth2.approval === "token" &&
        config.mcp.oauth2.token === undefined;
    const patch: ConfigMcpPatch = {};
    if (freshLike && !config.mcp.enabled) patch.enabled = true;
    if (config.mcp.oauth2.approval === "token" && config.mcp.oauth2.token === undefined) {
        approvalToken = generateOAuth2ApprovalToken();
        patch.oauth2 = {
            approval: "token",
            token: approvalToken,
        };
    }
    if (Object.keys(patch).length > 0) {
        await context.clients.config.update({ mcp: patch });
        if (approvalToken !== undefined)
            context.stderr.write(`OAuth2 approval\n  ${approvalToken}\n`);
        config = await readConfig(context);
    }

    const existingLocal = config.instances.find((instance) => instance.provider === "local");
    let localInstanceName: string;
    let sandboxEnabled: boolean | undefined;
    let sandboxNote: string | undefined;
    if (existingLocal !== undefined) {
        localInstanceName = existingLocal.name;
        sandboxEnabled = existingLocal.execution?.sandbox !== undefined;
        if (command.sandbox !== undefined) {
            sandboxNote = `ignored --sandbox ${command.sandbox}; existing local instance "${existingLocal.name}" was preserved`;
            context.stderr.write(`warning: ${sandboxNote}\n`);
        }
    } else {
        const collision = config.instances.find(
            (instance) => instance.name === defaultInitialInstanceName,
        );
        if (collision !== undefined) {
            throw createRemoteError({
                code: controlErrorCodes.instanceAlreadyExists,
                details: {
                    instance: defaultInitialInstanceName,
                    provider: collision.provider,
                },
                message: `Instance ${defaultInitialInstanceName} already exists with provider ${collision.provider}; refusing to replace it with the default local instance.`,
                retryable: false,
            });
        }
        const draft: InstanceCreateDraft = {
            mcp: {
                auth: "oauth2",
                oauth2: {
                    requiredScopes: ["mcp"],
                    resourceName: defaultInitialInstanceName,
                },
            },
            name: defaultInitialInstanceName,
            provider: "local",
        };
        // OS process sandbox stays strictly opt-in; never enable it by default.
        const wantSandbox = command.sandbox === "auto";
        if (wantSandbox) {
            const sandboxResolution = await resolveInitSandbox(context.homeDirectory);
            if (sandboxResolution.supported) {
                draft.execution = {
                    sandbox: {
                        content: { profile: "workspace-write" },
                        name: "auto",
                        phase: "process",
                    },
                };
                sandboxEnabled = true;
                sandboxNote = sandboxResolution.note;
            } else {
                sandboxEnabled = false;
                sandboxNote = sandboxResolution.note;
            }
        }
        await context.clients.instance.create(draft);
        instanceCreated = true;
        localInstanceName = defaultInitialInstanceName;
        config = await readConfig(context);
    }

    const localInstance = config.instances.find((instance) => instance.name === localInstanceName);
    if (localInstance === undefined)
        throw new Error(`Initialized local instance ${localInstanceName} is missing.`);

    let snapshot: InstanceSnapshot | undefined;
    if (localInstance.enabled) {
        snapshot = await context.clients.runtime(localInstance.name).start({
            input: context.stdin,
            output: context.stderr,
        });
    }

    const endpoint =
        config.mcp.enabled && localInstance.mcp.enabled && config.mcp.publicBaseUrl !== undefined
            ? joinEndpoint(config.mcp.publicBaseUrl, localInstance.mcp.path)
            : undefined;
    const localFallback =
        endpoint === undefined && config.mcp.enabled && localInstance.mcp.enabled
            ? joinEndpoint(
                  localMcpBaseUrl(config.mcp.listenHost, config.mcp.listenPort),
                  localInstance.mcp.path,
              )
            : undefined;
    const snippetEndpoint = endpoint ?? localFallback;
    const clientSnippet =
        command.client !== undefined && snippetEndpoint !== undefined
            ? buildClientSnippet(command.client, snippetEndpoint, localInstance.name, {
                  localFallback: endpoint === undefined,
              })
            : undefined;

    let doctor: DoctorSummary | undefined;
    let doctorAlerts:
        readonly Pick<DoctorCheck, "hint" | "id" | "severity" | "summary">[] | undefined;
    if (!command.noDoctor && typeof context.version === "function") {
        try {
            const report = await runDoctorReport(
                { instance: localInstance.name, quick: true },
                { ...context, controlNegotiated: true },
            );
            doctor = report.summary;
            const alerts = report.checks
                .filter((c) => c.severity === "fail" || c.severity === "warn")
                .map((c) => ({
                    ...(c.hint === undefined ? {} : { hint: c.hint }),
                    id: c.id,
                    severity: c.severity,
                    summary: c.summary,
                }));
            if (alerts.length > 0) doctorAlerts = alerts;
        } catch {
            // Quick self-check is best-effort and must not fail init.
        }
    }

    const webUrl =
        config.web?.enabled === true
            ? config.web.publicBaseUrl?.trim() ||
              localMcpBaseUrl(config.web.listenHost, config.web.listenPort)
            : undefined;
    const result: CliInitResult = {
        approval: config.mcp.oauth2.approval,
        ...(approvalToken === undefined ? {} : { approvalToken }),
        ...(clientSnippet === undefined ? {} : { clientSnippet }),
        controlRunning: true,
        ...(doctor === undefined ? {} : { doctor }),
        ...(doctorAlerts === undefined ? {} : { doctorAlerts }),
        ...(endpoint === undefined ? {} : { endpoint }),
        instance: localInstance.name,
        instanceCreated,
        instanceEnabled: localInstance.enabled,
        instanceReady: snapshot?.ready ?? false,
        mcpEnabled: config.mcp.enabled && localInstance.mcp.enabled,
        ...(command.preset === undefined ? {} : { preset: command.preset }),
        ...(sandboxEnabled === undefined ? {} : { sandboxEnabled }),
        ...(sandboxNote === undefined ? {} : { sandboxNote }),
        ...(webUrl === undefined ? {} : { webUrl }),
    };
    context.writeValue(result, renderInitResult(result));
    const shouldOfferRemoteAccess =
        !command.yes &&
        command.preset !== "minimal" &&
        command.preset !== "local-coding" &&
        (freshLike || command.preset === "remote-mcp") &&
        isInteractive(context) &&
        (await hasAccessCommand(context));
    if (shouldOfferRemoteAccess)
        await offerRemoteAccess(
            context,
            localInstance.mcp.path,
            localInstance.name,
            command.client,
        );
    return true;
}

async function readConfig(context: CliDispatchContext): Promise<ConfigView> {
    return (await context.clients.config.get()) as unknown as ConfigView;
}

function joinEndpoint(baseUrl: string, path: string): string {
    return `${baseUrl.replace(/\/+$/u, "")}${path}`;
}

function localMcpBaseUrl(listenHost: string, listenPort: number): string {
    const trimmed = listenHost.trim();
    const host =
        trimmed.length === 0 || trimmed === "0.0.0.0" || trimmed === "::" || trimmed === "[::]"
            ? "127.0.0.1"
            : trimmed.includes(":") && !trimmed.startsWith("[")
              ? `[${trimmed}]`
              : trimmed;
    return `http://${host}:${listenPort}`;
}

function renderInitResult(result: CliInitResult): string {
    const lines = [
        "DevShell is initialized.",
        "",
        `Instance: ${result.instance}${result.instanceReady ? " (ready)" : result.instanceEnabled ? " (started)" : " (disabled)"}${result.preset === undefined ? "" : ` [preset: ${result.preset}]`}`,
    ];
    if (result.sandboxEnabled === true) {
        lines.push(
            result.instanceCreated
                ? `Sandbox: enabled (auto / workspace-write${result.sandboxNote === undefined ? "" : ` — ${result.sandboxNote}`})`
                : `Sandbox: enabled${result.sandboxNote === undefined ? "" : ` (${result.sandboxNote})`}`,
        );
    } else if (result.sandboxNote !== undefined) {
        lines.push(
            `Sandbox: ${result.instanceCreated ? "skipped" : "unchanged"} (${result.sandboxNote})`,
        );
    }
    if (result.webUrl !== undefined) {
        lines.push("", "Web UI", `  ${result.webUrl}`);
    }
    if (result.endpoint !== undefined) {
        lines.push("", ...renderMcpEndpoints(result.endpoint));
        if (result.clientSnippet !== undefined) {
            lines.push("", ...renderClientSnippet(result.clientSnippet));
        }
    } else if (result.mcpEnabled) {
        lines.push("", "MCP", "  enabled (public URL not configured)");
        if (result.clientSnippet !== undefined) {
            lines.push("", ...renderClientSnippet(result.clientSnippet));
        }
    } else {
        lines.push("", "MCP", "  disabled (existing configuration preserved)");
    }
    lines.push("", "OAuth2 approval");
    if (result.approval === "tui") {
        lines.push("  TUI approval (existing configuration preserved)");
    } else if (result.approvalToken !== undefined) {
        lines.push(`  ${result.approvalToken}`);
    } else {
        lines.push("  token configured");
    }
    if (result.doctor !== undefined) {
        const { pass, warn, fail } = result.doctor;
        lines.push(
            "",
            "First-start self-check",
            `  ${pass} passed, ${warn} warning${warn === 1 ? "" : "s"}, ${fail} failed (run \`devshell doctor\` for full details)`,
        );
        for (const alert of result.doctorAlerts ?? []) {
            lines.push(`  [${alert.severity.toUpperCase()}] ${alert.summary}`);
            if (alert.hint !== undefined) {
                lines.push(`         hint: ${alert.hint}`);
            }
        }
    }
    lines.push("", "Open DevShell", "  devshell tui", "");
    return lines.join("\n");
}

async function resolveInitSandbox(
    homeDirectory?: string,
): Promise<{ note: string; supported: boolean }> {
    const workerBin = await resolveWorkerBinaryPath(homeDirectory);
    if (workerBin === undefined) {
        return {
            note: "devshell-worker binary not found for sandbox probe",
            supported: false,
        };
    }
    const probe = probeLocalHostSandbox(workerBin);
    if (probe === undefined) {
        return {
            note: "worker binary does not support probe-sandbox",
            supported: false,
        };
    }
    if (probe.landlock.supported) {
        return {
            note: `Linux Landlock ABI v${probe.landlock.abiVersion ?? 1}`,
            supported: true,
        };
    }
    if (probe.seatbelt.supported) {
        return {
            note: "macOS Seatbelt",
            supported: true,
        };
    }
    return {
        note: `OS process sandbox unavailable on ${probe.os}`,
        supported: false,
    };
}

function renderMcpEndpoints(endpoint: string): string[] {
    return [
        "MCP endpoints",
        `  Stateless: ${endpoint}/stateless  (recommended: Gemini Web / general MCP)`,
        `  Explicit: ${endpoint}/explicit  (stateful Context / Wait / Goal)`,
        `  OpenAI: ${endpoint}`,
        `  agy: ${endpoint}/agy-session`,
    ];
}

async function offerRemoteAccess(
    context: CliDispatchContext,
    endpointPath: string,
    instanceName: string,
    client?: InitClientKind,
): Promise<void> {
    async function readLine(prompt: string): Promise<string> {
        context.stdout.write(prompt);
        return (await readCommandLine(context.stdin)).trim();
    }
    const answer = (
        await readLine(
            [
                "MCP access",
                "1. Already public",
                "2. Cloudflare Tunnel",
                "3. SSH reverse",
                "4. Configure later",
                "selection [4]: ",
            ].join("\n"),
        )
    ).toLowerCase();
    if (answer === "1" || answer === "public") {
        while (true) {
            const value = await readLine(
                "Public base URL (e.g. https://devshell.example, without the Instance MCP path; blank to skip): ",
            );
            if (value.length === 0) return;
            let url: URL;
            try {
                url = new URL(value);
            } catch {
                context.stdout.write("Enter an absolute HTTP(S) base URL.\n");
                continue;
            }
            if (
                !["http:", "https:"].includes(url.protocol) ||
                url.username ||
                url.password ||
                url.search ||
                url.hash
            ) {
                context.stdout.write(
                    "Use an HTTP(S) base URL without credentials, query or fragment.\n",
                );
                continue;
            }
            const base = `${url.origin}${url.pathname}`.replace(/\/+$/u, "");
            if (
                /\/mcp(?:\/(?:openai-session|explicit|agy-session|stateless))?$/u.test(
                    url.pathname.replace(/\/+$/u, ""),
                )
            ) {
                context.stdout.write(
                    `Enter the base URL without the Instance endpoint ${endpointPath}.\n`,
                );
                continue;
            }
            await context.clients.config.update({ mcp: { publicBaseUrl: base } });
            const configuredEndpoint = joinEndpoint(base, endpointPath);
            const outputLines = [
                `MCP public base URL configured: ${base}`,
                ...renderMcpEndpoints(configuredEndpoint),
            ];
            if (client !== undefined) {
                outputLines.push(
                    "",
                    ...renderClientSnippet(
                        buildClientSnippet(client, configuredEndpoint, instanceName),
                    ),
                );
            }
            context.stdout.write(`${outputLines.join("\n")}\n`);
            return;
        }
    }
    if (answer === "2" || answer === "cloudflare") await runAccessCommand(context, ["cloudflare"]);
    if (answer === "3" || answer === "ssh") await runAccessCommand(context, ["ssh"]);
    if (
        client !== undefined &&
        (answer === "2" || answer === "cloudflare" || answer === "3" || answer === "ssh")
    ) {
        try {
            const updated = await readConfig(context);
            if (updated.mcp.publicBaseUrl !== undefined) {
                const configuredEndpoint = joinEndpoint(updated.mcp.publicBaseUrl, endpointPath);
                context.stdout.write(
                    `\n${renderClientSnippet(
                        buildClientSnippet(client, configuredEndpoint, instanceName),
                    ).join("\n")}\n`,
                );
            }
        } catch {
            // Best-effort follow-up snippet after external access command.
        }
    }
}

async function runAccessCommand(
    context: CliDispatchContext,
    args: readonly string[],
): Promise<void> {
    const result = await context.clients.cli.command("access", args, {
        relay: {
            input: context.stdin,
            stderr: context.stderr,
            stdout: context.stdout,
        },
        ...(context.remoteControl === true ? {} : { workingDirectory: process.cwd() }),
    });
    if (result.kind === "text") {
        const text = result.text ?? "";
        context.stdout.write(text.endsWith("\n") ? text : `${text}\n`);
    } else {
        context.writeJson(result.value ?? null);
    }
}

async function hasAccessCommand(context: CliDispatchContext): Promise<boolean> {
    try {
        return (await context.clients.cli.commands()).some((command) => command.id === "access");
    } catch {
        return false;
    }
}

function isInteractive(context: CliDispatchContext): boolean {
    return (
        context.outputFormat === "text" && "isTTY" in context.stdin && context.stdin.isTTY === true
    );
}

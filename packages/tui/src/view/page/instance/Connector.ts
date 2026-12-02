import {
    CONTROL_WEB_BASE_PATH,
    controlWebBasePath,
    defaultConfigNormalizeContext,
    type JsonValue,
} from "@portable-devshell/shared";

import type { BoxModel } from "../../../layout/Box.js";
import type { TuiDomainReader } from "../../../app/control/Reader.js";
import type { TuiAppState } from "../../../state/store/Model.js";
import { compactSummary, makeBox } from "../Support.js";
import {
    asRecord,
    editorDraft,
    readPath,
} from "../../../state/editor/Draft.js";
import {
    buttonLine,
    choiceLine,
    editorErrorLine,
    fieldLine,
    secretFieldLine,
} from "../../component/Editor.js";

export function buildConnectorPageBoxes(
    state: TuiAppState,
    reader: TuiDomainReader,
    instanceName: string | undefined,
): BoxModel[] {
    const instanceConfig =
        instanceName === undefined
            ? undefined
            : selectedInstanceDraft(reader, instanceName);
    const mcpConfig = globalMcpDraft(reader);
    const webConfig = globalWebDraft(reader);
    const instanceDraft =
        instanceName === undefined || instanceConfig === undefined
            ? undefined
            : editorDraft(state, `config:${instanceName}`, instanceConfig);
    const mcpDraft = editorDraft(state, "connector", mcpConfig);
    const webDraft = editorDraft(state, "web", webConfig);
    const instanceDirty =
        instanceName !== undefined &&
        state.ui.dirtyForms[`config:${instanceName}`] === true;
    const globalDirty = state.ui.dirtyForms["connector"] === true;
    const webDirty = state.ui.dirtyForms["web"] === true;
    const instanceUnsaved = instanceDirty ? " [UNSAVED]" : "";
    const globalUnsaved = globalDirty ? " [UNSAVED]" : "";
    const webUnsaved = webDirty ? " [UNSAVED]" : "";
    const affectedScopes =
        [
            instanceDirty ? "instance" : undefined,
            globalDirty ? "mcp" : undefined,
            webDirty ? "web" : undefined,
        ]
            .filter(Boolean)
            .join(" + ") || "none";
    const endpoint =
        instanceName === undefined || instanceConfig === undefined
            ? globalPublicMcpEndpoint(mcpConfig)
            : endpointPreview(
                  mcpConfig,
                  readPath(instanceConfig, "mcp.path"),
                  instanceName,
              );
    const localEndpoint =
        instanceName === undefined || instanceConfig === undefined
            ? globalMcpListener(mcpConfig)
            : localMcpEndpoint(
                  mcpConfig,
                  readPath(instanceConfig, "mcp.path"),
                  instanceName,
              );
    const webEndpoint = webUiEndpoint(webConfig);
    const runtime = runtimeStatus(reader, instanceConfig, mcpConfig, endpoint);
    const mcpStatus = reader.mcp.status;
    const oauthBlocked =
        mcpStatus?.authMode === "oauth2" && mcpStatus.oauthReady !== true;
    const localValue =
        runtime.runtime === "running" && !oauthBlocked
            ? localEndpoint.value
            : "unavailable";
    const publicValue =
        runtime.runtime === "running" &&
        !oauthBlocked &&
        endpoint.reason === undefined
            ? endpoint.value.replace(/^endpoint=/, "")
            : "unavailable";
    const currentAuthMode =
        instanceConfig === undefined
            ? undefined
            : readPath(instanceConfig, "mcp.auth");
    const authMode =
        instanceDraft === undefined
            ? undefined
            : readPath(instanceDraft, "mcp.auth");
    const webAuthMode = readPath(webDraft, "auth");
    const restartPending = state.ui.controlRestartRequired;
    const configuredPublicValue =
        endpoint.reason === undefined
            ? endpoint.value.replace(/^endpoint=/, "")
            : "unavailable";

    const boxes = [
        makeBox(state, "connections", instanceName, {
            detailLines: restartPending
                ? [
                      `Configured local   ${localEndpoint.value}`,
                      `Configured public  ${configuredPublicValue}`,
                      `Configured Web UI  ${webEndpoint.value}`,
                      `Configured auth    ${String(currentAuthMode ?? "none")}`,
                      "State              saved configuration is not live",
                      "Action             Restart Control to apply endpoint changes",
                  ]
                : [
                      `Local MCP          ${localValue}`,
                      `Public MCP         ${publicValue}`,
                      ...(instanceName === undefined ? [] : [
                          "MCP modes          OpenAI: bare URL or /openai-session",
                          ...([
                              ["Explicit", "/explicit"],
                              ["AGY", "/agy-session"],
                              ["Stateless", "/stateless"],
                          ] as const).flatMap(([label, suffix]) => [
                              `Local ${label.padEnd(13)}${localValue === "unavailable" ? localValue : localValue + suffix}`,
                              `Public ${label.padEnd(12)}${publicValue === "unavailable" ? publicValue : publicValue + suffix}`,
                          ]),
                          ...(instanceConfig !== undefined &&
                              (readPath(instanceConfig, "security.effectiveMode") ?? readPath(instanceConfig, "security.mode")) === "workspace"
                              ? ["Stateless          unavailable for absolute paths under workspace security"]
                              : []),
                      ]),
                      `Web UI             ${webEndpoint.value}`,
                      `Runtime            ${runtime.runtime}`,
                      `Auth               ${String(currentAuthMode ?? "none")}`,
                      ...(runtime.reason === "ready"
                          ? []
                          : [`Runtime reason     ${runtime.reason}`]),
                      ...(localEndpoint.reason === undefined
                          ? []
                          : [`Local reason       ${localEndpoint.reason}`]),
                      ...(endpoint.reason === undefined
                          ? []
                          : [`Public reason      ${endpoint.reason}`]),
                      ...(webEndpoint.reason === undefined
                          ? []
                          : [`Web reason         ${webEndpoint.reason}`]),
                  ],
            id: "connection-endpoints",
            status: restartPending
                ? "warning"
                : runtime.runtime === "running" && runtime.reason === "ready"
                  ? "ready"
                  : runtime.runtime === "disabled"
                    ? "disabled"
                    : "warning",
            summaryLines: restartPending
                ? ["saved configuration pending Control restart"]
                : [`local=${localValue}`, `public=${publicValue}`],
            title: `Connection Endpoints${restartPending ? " [RESTART REQUIRED]" : ""}`,
        }),
        makeBox(state, "connections", instanceName, {
            detailLines: [
                choiceLine(
                    "instance.mcp.enabled",
                    "mcp.enabled",
                    instanceDraft === undefined
                        ? undefined
                        : readPath(instanceDraft, "mcp.enabled"),
                ),
                fieldLine(
                    "instance.mcp.path",
                    "mcp.path",
                    instanceDraft === undefined
                        ? undefined
                        : readPath(instanceDraft, "mcp.path"),
                ),
                ...editorErrorLine(state, "connector", "mcp-endpoint", ["mcp"]),
            ],
            id: "mcp-endpoint",
            status: "normal",
            summaryLines: [
                compactSummary(
                    [
                        "enabled",
                        String(
                            instanceDraft === undefined
                                ? false
                                : (readPath(instanceDraft, "mcp.enabled") ??
                                      false),
                        ),
                    ],
                    [
                        "path",
                        String(
                            instanceDraft === undefined
                                ? "-"
                                : (readPath(instanceDraft, "mcp.path") ?? "-"),
                        ),
                    ],
                ),
            ],
            title: `[Instance] MCP Endpoint${instanceUnsaved}`,
        }),
        makeBox(state, "connections", instanceName, {
            detailLines: [
                fieldLine(
                    "listenHost",
                    "listenHost",
                    readPath(mcpDraft, "listenHost"),
                ),
                fieldLine(
                    "listenPort",
                    "listenPort",
                    readPath(mcpDraft, "listenPort"),
                ),
                fieldLine(
                    "publicBaseUrl",
                    "publicBaseUrl",
                    readPath(mcpDraft, "publicBaseUrl"),
                ),
                fieldLine(
                    "additionalBaseUrls",
                    "additionalBaseUrls",
                    readPath(mcpDraft, "additionalBaseUrls") ?? [],
                ),
                fieldLine(
                    "modelOutput.defaultTokens",
                    "defaultTokens",
                    readPath(mcpDraft, "modelOutput.defaultTokens"),
                ),
                fieldLine(
                    "modelOutput.maxTokens",
                    "maxTokens",
                    readPath(mcpDraft, "modelOutput.maxTokens"),
                ),
                ...editorErrorLine(state, "connector", "public-base-url", [
                    "listenHost",
                    "listenPort",
                    "publicBaseUrl",
                    "additionalBaseUrls",
                    "modelOutput",
                ]),
            ],
            id: "public-base-url",
            summaryLines: [
                compactSummary(
                    ["host", String(readPath(mcpDraft, "listenHost") ?? "-")],
                    [
                        "baseUrl",
                        String(readPath(mcpDraft, "publicBaseUrl") ?? "-"),
                    ],
                ),
            ],
            title: `[Global] Public Base URL${globalUnsaved}`,
        }),
        makeBox(state, "connections", instanceName, {
            detailLines: [
                choiceLine(
                    "web.enabled",
                    "enabled",
                    readPath(webDraft, "enabled"),
                ),
                choiceLine("web.auth", "auth", webAuthMode),
                ...(webAuthMode === "token"
                    ? [
                          secretFieldLine(
                              "web.token",
                              "token",
                              readPath(webDraft, "token"),
                          ),
                      ]
                    : []),
                ...(webAuthMode === "oauth2"
                    ? [
                          fieldLine(
                              "web.oauth2.resourceName",
                              "resource",
                              readPath(webDraft, "oauth2.resourceName"),
                          ),
                          fieldLine(
                              "web.oauth2.requiredScopes",
                              "scopes",
                              readPath(webDraft, "oauth2.requiredScopes"),
                          ),
                          fieldLine(
                              "web.oauth2.documentationUrl",
                              "documentationUrl",
                              readPath(webDraft, "oauth2.documentationUrl"),
                          ),
                      ]
                    : []),
                fieldLine(
                    "web.listenHost",
                    "listenHost",
                    readPath(webDraft, "listenHost"),
                ),
                fieldLine(
                    "web.listenPort",
                    "listenPort",
                    readPath(webDraft, "listenPort"),
                ),
                fieldLine(
                    "web.publicBaseUrl",
                    "publicBaseUrl",
                    readPath(webDraft, "publicBaseUrl"),
                ),
                ...editorErrorLine(state, "connector", "web", [
                    "web",
                    "auth",
                    "oauth2",
                    "token",
                ]),
            ],
            id: "web",
            summaryLines: [
                compactSummary(
                    ["enabled", String(readPath(webDraft, "enabled") ?? false)],
                    [
                        "listener",
                        `${String(readPath(webDraft, "listenHost") ?? "-")}:${String(readPath(webDraft, "listenPort") ?? "-")}`,
                    ],
                ),
            ],
            title: `[Global] Web UI${webUnsaved}`,
        }),
        makeBox(state, "connections", instanceName, {
            detailLines: [
                choiceLine("mcp.auth", "mcp.auth", authMode),
                ...(authMode === "token"
                    ? [
                          secretFieldLine(
                              "mcp.token",
                              "mcp.token",
                              instanceDraft === undefined
                                  ? undefined
                                  : readPath(instanceDraft, "mcp.token"),
                          ),
                      ]
                    : []),
                ...(authMode === "oauth2"
                    ? [
                          fieldLine(
                              "mcp.oauth2.resourceName",
                              "resource",
                              instanceDraft === undefined
                                  ? undefined
                                  : readPath(
                                        instanceDraft,
                                        "mcp.oauth2.resourceName",
                                    ),
                          ),
                          fieldLine(
                              "mcp.oauth2.requiredScopes",
                              "scopes",
                              instanceDraft === undefined
                                  ? undefined
                                  : readPath(
                                        instanceDraft,
                                        "mcp.oauth2.requiredScopes",
                                    ),
                          ),
                      ]
                    : []),
                ...editorErrorLine(state, "connector", "auth", [
                    "mcp",
                    "auth",
                    "oauth2",
                    "token",
                ]),
            ],
            id: "auth",
            status: "normal",
            summaryLines: [
                compactSummary(
                    ["mode", String(authMode ?? "-")],
                    ["namespace", instanceName ?? "-"],
                ),
            ],
            title: `[Instance] Auth${instanceUnsaved}`,
        }),
        makeBox(state, "connections", instanceName, {
            detailLines: [
                `Affected scopes    ${affectedScopes}`,
                `Instance changes   ${instanceDirty ? "yes" : "no"}`,
                `MCP changes        ${globalDirty ? "yes" : "no"}`,
                `Web changes        ${webDirty ? "yes" : "no"}`,
                ...editorErrorLine(state, "connector", "connector-actions", []),
                buttonLine(
                    "save",
                    "Save",
                    !instanceDirty && !globalDirty && !webDirty,
                ),
                buttonLine(
                    "cancel",
                    "Cancel",
                    !instanceDirty && !globalDirty && !webDirty,
                ),
                buttonLine(
                    "restart-control",
                    "Restart Control",
                    !state.ui.controlRestartRequired,
                ),
            ],
            id: "connector-actions",
            status:
                state.interaction.editor?.kind === "connector" &&
                state.interaction.editor.error !== undefined
                    ? "failed"
                    : instanceDirty || globalDirty || webDirty
                      ? "warning"
                      : "normal",
            summaryLines: [
                compactSummary(
                    ["scopes", affectedScopes],
                    [
                        "dirty",
                        instanceDirty || globalDirty || webDirty ? "yes" : "no",
                    ],
                ),
            ],
            title: "Page Actions",
        }),
    ];
    return instanceName === undefined
        ? boxes.filter((box) => box.id !== "mcp-endpoint" && box.id !== "auth")
        : boxes;
}

function globalMcpListener(mcp: Record<string, JsonValue>): {
    reason?: string;
    value: string;
} {
    const host = readPath(mcp, "listenHost");
    const port = readPath(mcp, "listenPort");
    if (
        typeof host !== "string" ||
        typeof port !== "number" ||
        !Number.isInteger(port) ||
        port < 1
    ) {
        return {
            reason: "listener host/port unavailable",
            value: "unavailable",
        };
    }
    const localHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
    const authority = localHost.includes(":") ? `[${localHost}]` : localHost;
    return { value: `http://${authority}:${port}` };
}

function globalPublicMcpEndpoint(mcp: Record<string, JsonValue>): {
    reason?: string;
    value: string;
} {
    const value = readPath(mcp, "publicBaseUrl");
    if (typeof value !== "string" || value.length === 0) {
        return {
            reason: "missing publicBaseUrl",
            value: "endpoint=unavailable",
        };
    }
    try {
        return {
            value: `endpoint=${new URL(value).toString().replace(/\/$/u, "")}`,
        };
    } catch {
        return {
            reason: "invalid publicBaseUrl",
            value: "endpoint=unavailable",
        };
    }
}

function localMcpEndpoint(
    mcp: Record<string, JsonValue>,
    configuredPath: JsonValue | undefined,
    instanceName: string,
): { reason?: string; value: string } {
    const host = readPath(mcp, "listenHost");
    const port = readPath(mcp, "listenPort");
    if (
        typeof host !== "string" ||
        typeof port !== "number" ||
        !Number.isInteger(port) ||
        port < 1
    ) {
        return {
            reason: "listener host/port unavailable",
            value: "unavailable",
        };
    }
    const localHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
    const authority = localHost.includes(":") ? `[${localHost}]` : localHost;
    const path =
        typeof configuredPath === "string" && configuredPath.length > 0
            ? configuredPath
            : `/${instanceName}/mcp`;
    return {
        value: `http://${authority}:${port}${path.startsWith("/") ? path : `/${path}`}`,
    };
}

function webUiEndpoint(web: Record<string, JsonValue>): {
    reason?: string;
    value: string;
} {
    const disabled = readPath(web, "enabled") !== true;
    if (disabled) return { reason: "Web UI is disabled", value: "unavailable" };
    const publicBaseUrl = readPath(web, "publicBaseUrl");
    if (typeof publicBaseUrl === "string" && publicBaseUrl.length > 0) {
        try {
            const base = new URL(publicBaseUrl);
            const value = new URL(
                controlWebBasePath(publicBaseUrl),
                base.origin,
            )
                .toString()
                .replace(/\/$/u, "");
            return { value };
        } catch {
            return {
                reason: "invalid web.publicBaseUrl",
                value: "unavailable",
            };
        }
    }
    const host = readPath(web, "listenHost");
    const port = readPath(web, "listenPort");
    if (
        typeof host !== "string" ||
        typeof port !== "number" ||
        !Number.isInteger(port) ||
        port < 1
    ) {
        return {
            reason: "listener host/port unavailable",
            value: "unavailable",
        };
    }
    const localHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
    const authority = localHost.includes(":") ? `[${localHost}]` : localHost;
    return { value: `http://${authority}:${port}${CONTROL_WEB_BASE_PATH}` };
}

function selectedInstanceDraft(
    reader: TuiDomainReader,
    instanceName: string,
): Record<string, JsonValue> {
    const entries = reader.config.view?.instances;
    const entry = Array.isArray(entries)
        ? entries.find((value) => asRecord(value)?.name === instanceName)
        : undefined;
    return (
        asRecord(entry) ?? {
            extensions: {
                model: [
                    ...defaultConfigNormalizeContext.defaultModelExtensions,
                ],
            },
            mcp: {
                auth: "none",
                enabled: true,
                path: `/${instanceName}/mcp`,
            },
            name: instanceName,
            workspace: { enabled: false },
        }
    );
}

function globalMcpDraft(reader: TuiDomainReader): Record<string, JsonValue> {
    return (
        asRecord(reader.config.view?.mcp) ?? {
            enabled: false,
            listenHost: "127.0.0.1",
            listenPort: 0,
        }
    );
}

function globalWebDraft(reader: TuiDomainReader): Record<string, JsonValue> {
    return (
        asRecord(reader.config.view?.web) ?? {
            auth: "none",
            enabled: false,
            listenHost: "127.0.0.1",
            listenPort: 0,
        }
    );
}

function endpointPreview(
    mcp: Record<string, JsonValue>,
    configuredPath: JsonValue | undefined,
    instanceName: string,
): { reason?: string; value: string } {
    const publicBaseUrl = readPath(mcp, "publicBaseUrl");
    if (typeof publicBaseUrl !== "string" || publicBaseUrl.length === 0) {
        return {
            reason: "missing publicBaseUrl",
            value: "endpoint=unavailable",
        };
    }

    try {
        const baseUrl = new URL(publicBaseUrl);
        const path =
            typeof configuredPath === "string" && configuredPath.length > 0
                ? configuredPath
                : `/${instanceName}/mcp`;
        const endpointPath = path.startsWith("/") ? path.slice(1) : path;
        const normalizedBaseUrl = baseUrl.toString().endsWith("/")
            ? baseUrl.toString().slice(0, -1)
            : baseUrl.toString();
        return {
            value: `endpoint=${new URL(endpointPath, `${normalizedBaseUrl}/`).toString()}`,
        };
    } catch {
        return {
            reason: "invalid publicBaseUrl",
            value: "endpoint=unavailable",
        };
    }
}

function runtimeStatus(
    reader: TuiDomainReader,
    instance: Record<string, JsonValue> | undefined,
    mcp: Record<string, JsonValue>,
    endpoint: { reason?: string; value: string },
): { reason: string; runtime: string } {
    if (
        (instance !== undefined &&
            readPath(instance, "mcp.enabled") !== true) ||
        readPath(mcp, "enabled") !== true
    ) {
        return { reason: "MCP is disabled", runtime: "disabled" };
    }
    const status = reader.mcp.status;
    if (status?.running !== true) {
        return {
            reason:
                typeof status?.reason === "string"
                    ? status.reason
                    : "MCP host is not listening",
            runtime: "stopped",
        };
    }
    if (status.authMode === "oauth2" && status.oauthReady !== true) {
        return { reason: "OAuth runtime is not ready", runtime: "running" };
    }
    if (endpoint.reason !== undefined) {
        return { reason: endpoint.reason, runtime: "running" };
    }
    return { reason: "ready", runtime: "running" };
}

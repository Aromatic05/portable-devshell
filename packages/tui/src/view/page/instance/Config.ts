import {
    configInstanceChangedPaths,
    configInstanceRequiresRestart,
    defaultConfigNormalizeContext,
    type JsonValue,
} from "@portable-devshell/shared";

import type { BoxModel } from "../../../layout/Box.js";
import type { TuiDomainReader } from "../../../app/control/Reader.js";
import type { TuiAppState } from "../../../state/store/Model.js";
import {
    buildSelectedInstancePageContext,
    compactSummary,
    makeBox,
} from "../Support.js";
import {
    asRecord,
    editorDraft,
    readPath,
} from "../../../state/editor/Draft.js";
import {
    normalizeTuiInstanceEditorRecord,
    toTuiInstanceEditorRecord,
    tuiEditorRecordsEqual,
} from "../../../state/editor/Config.js";
import {
    buttonLine,
    choiceLine,
    editableLine,
    editorErrorLine,
    fieldLine,
    secretRecordFieldLine,
} from "../../component/Editor.js";

export function buildConfigPageBoxes(
    state: TuiAppState,
    reader: TuiDomainReader,
    instanceName: string,
): BoxModel[] {
    const { instance, snapshot } = buildSelectedInstancePageContext(
        reader,
        instanceName,
    );
    const fallback = comparableInstanceDraft(
        instanceDraft(reader, instanceName),
    );
    const draft = editorDraft(state, `config:${instanceName}`, fallback);
    const comparableDraft = comparableInstanceDraft(draft);
    const dirty = !tuiEditorRecordsEqual(fallback, comparableDraft, true);
    const unsaved = dirty ? " [UNSAVED]" : "";
    const restartRequired = configInstanceRequiresRestart(
        fallback,
        comparableDraft,
    );
    const running =
        snapshot?.daemonState === "running" || snapshot?.ready === true;
    const selfManaged = snapshot?.reverse?.managementMode === "selfManaged";
    const remoteRestartRequired = restartRequired && running && selfManaged;
    const changes = draftDiff(fallback, comparableDraft);

    return [
        makeBox(state, "config", instanceName, {
            detailLines: [
                choiceLine("enabled", "enabled", readPath(draft, "enabled")),
                choiceLine("provider", "provider", readPath(draft, "provider")),
                fieldLine(
                    "description",
                    "description",
                    readPath(draft, "description"),
                ),
                fieldLine("tags", "tags", readPath(draft, "tags") ?? []),
                ...editorErrorLine(state, "config", "configuration", [
                    "enabled",
                    "provider",
                    "description",
                    "tags",
                ]),
            ],
            id: "configuration",
            status: configStatus(
                state,
                ["enabled", "provider", "description", "tags"],
                instance?.enabled === false ? "disabled" : "normal",
            ),
            summaryLines: [
                compactSummary(
                    [
                        "provider",
                        stringValue(readPath(draft, "provider"), "unknown"),
                    ],
                    ...tagSummaryEntries(readPath(draft, "tags")),
                ),
            ],
            title: "General",
        }),
        makeBox(state, "config", instanceName, {
            detailLines: [
                ...providerLines(draft),
                ...editorErrorLine(state, "config", "provider", [
                    "provider",
                    "ssh",
                    "container",
                    "dockerBinary",
                    "podmanBinary",
                ]),
            ],
            id: "provider",
            status: configStatus(
                state,
                [
                    "provider",
                    "ssh",
                    "container",
                    "dockerBinary",
                    "podmanBinary",
                ],
                "normal",
            ),
            summaryLines: [
                compactSummary([
                    "provider",
                    stringValue(readPath(draft, "provider"), "unknown"),
                ]),
            ],
            title: "Provider",
        }),
        makeBox(state, "config", instanceName, {
            detailLines: [
                choiceLine(
                    "mcp.enabled",
                    "mcp.enabled",
                    readPath(draft, "mcp.enabled"),
                ),
                {
                    id: "mcp-path",
                    text: `mcp.path           ${stringValue(readPath(draft, "mcp.path"), `/${instanceName}/mcp`)} (fixed)`,
                },
                ...editorErrorLine(state, "config", "mcp", ["mcp"]),
            ],
            id: "mcp",
            status: configStatus(state, ["mcp"], "normal"),
            summaryLines: [
                compactSummary(
                    [
                        "enabled",
                        stringValue(readPath(draft, "mcp.enabled"), "false"),
                    ],
                ),
            ],
            title: "MCP",
        }),
        makeBox(state, "config", instanceName, {
            detailLines: [
                choiceLine(
                    "workspace.enabled",
                    "workspace.enabled",
                    readPath(draft, "workspace.enabled"),
                ),
                choiceLine(
                    "workspace.inlineToolCalls",
                    "workspace.inlineToolCalls",
                    readPath(draft, "workspace.inlineToolCalls") ?? false,
                ),
                "Inline ToolCall UI is off by default; only selected tools can render their own cards.",
                "Disabling Workspace retires app presence, wait recovery, and Goal continuation without stopping the Worker.",
                ...editorErrorLine(state, "config", "workspace", ["workspace"]),
            ],
            id: "workspace",
            status: configStatus(
                state,
                ["workspace"],
                readPath(draft, "workspace.enabled") === false
                    ? "disabled"
                    : "normal",
            ),
            summaryLines: [
                compactSummary(
                    ["enabled", stringValue(readPath(draft, "workspace.enabled"), "false")],
                    ["inline", stringValue(readPath(draft, "workspace.inlineToolCalls"), "false")],
                ),
            ],
            title: "Workspace",
        }),
        makeBox(state, "config", instanceName, {
            detailLines: [
                fieldLine(
                    "extensions.model",
                    "model",
                    readPath(draft, "extensions.model"),
                ),
                ...editorErrorLine(state, "config", "model-extensions", [
                    "extensions",
                ]),
            ],
            id: "model-extensions",
            status: configStatus(state, ["extensions"], "normal"),
            summaryLines: [
                compactSummary([
                    "allowed",
                    stringValue(readPath(draft, "extensions.model"), "none"),
                ]),
            ],
            title: "Model Extensions",
        }),
        makeBox(state, "config", instanceName, {
            detailLines: [
                "",
                choiceLine(
                    "security.mode",
                    "security.mode",
                    readPath(draft, "security.mode"),
                ),
                remoteFieldLine(readPath(draft, "security.remote")),
                "Remote ACL: * (all), comma-separated instance names, or empty (disabled).",
                choiceLine(
                    "approvalPolicy.mode",
                    "approvalPolicy.mode",
                    readPath(draft, "approvalPolicy.mode"),
                ),
                ...editorErrorLine(state, "config", "security", [
                    "security",
                    "approvalPolicy",
                ]),
            ],
            id: "security",
            status: securityStatus(state, draft),
            summaryLines: [
                compactSummary(
                    [
                        "security",
                        stringValue(
                            readPath(draft, "security.mode"),
                            "disabled",
                        ),
                    ],
                    [
                        "remote",
                        formatRemoteSummary(readPath(draft, "security.remote")),
                    ],
                    [
                        "approval",
                        stringValue(
                            readPath(draft, "approvalPolicy.mode"),
                            "disabled",
                        ),
                    ],
                ),
            ],
            title: "Security & Approval",
        }),
        makeBox(state, "config", instanceName, {
            detailLines: [
                fieldLine(
                    "tools.scheduler.maxRunning",
                    "maxRunning",
                    readPath(draft, "tools.scheduler.maxRunning"),
                ),
                fieldLine(
                    "tools.scheduler.maxRunningPerSession",
                    "perSession",
                    readPath(draft, "tools.scheduler.maxRunningPerSession"),
                ),
                fieldLine(
                    "tools.scheduler.queueDepth",
                    "queueDepth",
                    readPath(draft, "tools.scheduler.queueDepth"),
                ),
                fieldLine(
                    "tools.scheduler.queueDepthPerSession",
                    "queuePerSession",
                    readPath(draft, "tools.scheduler.queueDepthPerSession"),
                ),
                fieldLine(
                    "tools.scheduler.queueTimeoutMs",
                    "queueTimeoutMs",
                    readPath(draft, "tools.scheduler.queueTimeoutMs"),
                ),
                ...editorErrorLine(state, "config", "tool-runtime", [
                    "tools",
                    "scheduler",
                ]),
            ],
            id: "tool-runtime",
            status: configStatus(state, ["tools", "scheduler"], "normal"),
            summaryLines: [
                compactSummary(
                    [
                        "maxRunning",
                        stringValue(
                            readPath(draft, "tools.scheduler.maxRunning"),
                            "default",
                        ),
                    ],
                    [
                        "queueDepth",
                        stringValue(
                            readPath(draft, "tools.scheduler.queueDepth"),
                            "default",
                        ),
                    ],
                ),
            ],
            title: "Tool Runtime",
        }),
        makeBox(state, "config", instanceName, {
            detailLines: [
                fieldLine(
                    "logs.retentionDays",
                    "retentionDays",
                    readPath(draft, "logs.retentionDays"),
                ),
                fieldLine(
                    "logs.maxBytes",
                    "maxBytes",
                    readPath(draft, "logs.maxBytes"),
                ),
                fieldLine(
                    "logs.eventBufferSize",
                    "eventBufferSize",
                    readPath(draft, "logs.eventBufferSize"),
                ),
                ...editorErrorLine(state, "config", "logs", ["logs"]),
            ],
            id: "logs",
            status: configStatus(state, ["logs"], "normal"),
            summaryLines: [
                compactSummary(
                    [
                        "retention",
                        stringValue(
                            readPath(draft, "logs.retentionDays"),
                            "default",
                        ),
                    ],
                    [
                        "maxBytes",
                        stringValue(
                            readPath(draft, "logs.maxBytes"),
                            "default",
                        ),
                    ],
                    [
                        "buffer",
                        stringValue(
                            readPath(draft, "logs.eventBufferSize"),
                            "default",
                        ),
                    ],
                ),
            ],
            title: "Logs",
        }),
        makeBox(state, "config", instanceName, {
            detailLines: [
                `Apply mode          ${restartRequired ? (selfManaged ? "remote restart required" : "restart required") : "hot apply"}`,
                ...editorErrorLine(
                    state,
                    "config",
                    "configuration-actions",
                    [],
                ),
                ...(remoteRestartRequired
                    ? [
                          "Stop this worker on the remote machine, save while it is offline, then start it on the remote machine.",
                      ]
                    : restartRequired && running
                      ? [
                            "Save Only is unavailable until the instance is stopped.",
                        ]
                      : []),
                ...(dirty
                    ? [
                          "",
                          {
                              id: "pending-changes",
                              text: "Pending changes",
                              tone: "warning" as const,
                          },
                          ...changes.map((change, index) => ({
                              id: `pending-change:${index}`,
                              text: change,
                              tone: "warning" as const,
                          })),
                      ]
                    : [
                          "",
                          {
                              id: "no-pending-changes",
                              text: "No pending changes. Hot apply is available.",
                              tone: "success" as const,
                          },
                      ]),
                "",
                "Actions",
                buttonLine("reload", "Reload"),
                buttonLine("save", "Save Only", restartRequired && running),
                buttonLine(
                    "save-restart",
                    "Save & Restart",
                    !running || !restartRequired || selfManaged,
                ),
                buttonLine("cancel", "Cancel"),
                buttonLine("delete", "Delete"),
            ],
            id: "configuration-actions",
            status:
                state.interaction.editor?.kind === "config" &&
                state.interaction.editor.error !== undefined
                    ? "failed"
                    : dirty
                      ? "warning"
                      : restartRequired
                        ? "warning"
                        : "ready",
            summaryLines: [
                compactSummary(["apply", restartRequired ? "restart" : "hot"]),
            ],
            title: `Actions${unsaved}`,
        }),
    ];
}

function configStatus(
    state: TuiAppState,
    fields: readonly string[],
    fallback: "disabled" | "normal",
): "disabled" | "failed" | "normal" {
    const error =
        state.interaction.editor?.kind === "config"
            ? state.interaction.editor.error
            : undefined;
    return error !== undefined && fields.some((field) => error.includes(field))
        ? "failed"
        : fallback;
}

function securityStatus(
    state: TuiAppState,
    draft: Record<string, JsonValue>,
): "disabled" | "failed" | "normal" | "ready" | "warning" {
    const validation = configStatus(
        state,
        ["security", "approvalPolicy"],
        "normal",
    );
    if (validation === "failed") {
        return validation;
    }

    const securityMode = readPath(draft, "security.mode");
    const approvalMode = readPath(draft, "approvalPolicy.mode");
    if (approvalMode === "deny") {
        return "failed";
    }
    if (approvalMode === "ask" || securityMode === "disabled") {
        return "warning";
    }
    if (approvalMode === "allow" && securityMode === "workspace") {
        return "ready";
    }
    if (approvalMode === "disabled") {
        return "disabled";
    }
    return "normal";
}

function draftDiff(
    previous: Record<string, JsonValue>,
    next: Record<string, JsonValue>,
): string[] {
    const paths = configInstanceChangedPaths(previous, next);
    return paths.length === 0
        ? ["No semantic changes detected."]
        : paths.map(
              (path) =>
                  `~ ${path}: ${display(readPath(previous, path))} → ${display(readPath(next, path))}`,
          );
}

function display(value: JsonValue | undefined): string {
    if (value === undefined) return "<unset>";
    return typeof value === "string"
        ? JSON.stringify(value)
        : JSON.stringify(value);
}

function providerLines(
    draft: Record<string, JsonValue>,
): Array<{ id: string; text: string }> {
    const provider = readPath(draft, "provider");
    if (provider === "ssh") {
        return [
            fieldLine(
                "ssh.command",
                "ssh.command",
                readPath(draft, "ssh.command"),
            ),
        ];
    }
    if (provider !== "docker" && provider !== "podman") {
        return ["No provider-specific settings."].map((text, index) => ({
            id: `provider-info:${index}`,
            text,
        }));
    }

    const mode = readPath(draft, "container.mode");
    const common = [
        choiceLine("container.mode", "container.mode", mode),
        ...(provider === "docker"
            ? [
                  fieldLine(
                      "dockerBinary",
                      "dockerBinary",
                      readPath(draft, "dockerBinary"),
                  ),
              ]
            : [
                  fieldLine(
                      "podmanBinary",
                      "podmanBinary",
                      readPath(draft, "podmanBinary"),
                  ),
              ]),
    ];
    switch (mode) {
        case "preset":
            return [
                ...common,
                fieldLine(
                    "container.preset",
                    "container.preset",
                    readPath(draft, "container.preset"),
                ),
                fieldLine(
                    "container.image",
                    "container.image",
                    readPath(draft, "container.image"),
                ),
                ...managedContainerLines(draft),
            ];
        case "dockerfile":
            return [
                ...common,
                fieldLine(
                    "container.build.context",
                    "build.context",
                    readPath(draft, "container.build.context"),
                ),
                fieldLine(
                    "container.build.dockerfile",
                    "build.dockerfile",
                    readPath(draft, "container.build.dockerfile"),
                ),
                fieldLine(
                    "container.build.tag",
                    "build.tag",
                    readPath(draft, "container.build.tag"),
                ),
                ...managedContainerLines(draft),
            ];
        case "compose":
            return [
                ...common,
                fieldLine(
                    "container.compose.file",
                    "compose.file",
                    readPath(draft, "container.compose.file"),
                ),
                fieldLine(
                    "container.compose.service",
                    "compose.service",
                    readPath(draft, "container.compose.service"),
                ),
                fieldLine(
                    "container.compose.projectName",
                    "compose.project",
                    readPath(draft, "container.compose.projectName"),
                ),
            ];
        case "existingStoppedContainer":
            return [
                ...common,
                fieldLine(
                    "container.containerName",
                    "container.name",
                    readPath(draft, "container.containerName"),
                ),
                fieldLine(
                    "container.adoptLifecycle",
                    "adoptLifecycle",
                    readPath(draft, "container.adoptLifecycle"),
                ),
            ];
        case "existingImage":
        default:
            return [
                ...common,
                fieldLine(
                    "container.image",
                    "container.image",
                    readPath(draft, "container.image"),
                ),
                ...managedContainerLines(draft),
            ];
    }
}

function managedContainerLines(
    draft: Record<string, JsonValue>,
): Array<{ id: string; text: string }> {
    return [
        fieldLine(
            "container.containerName",
            "container.name",
            readPath(draft, "container.containerName"),
        ),
        fieldLine(
            "container.user",
            "container.user",
            readPath(draft, "container.user"),
        ),
        fieldLine(
            "container.network",
            "container.network",
            readPath(draft, "container.network"),
        ),
        fieldLine(
            "container.mounts",
            "mounts JSON",
            readPath(draft, "container.mounts"),
        ),
        secretRecordFieldLine(
            "container.env",
            "container env",
            readPath(draft, "container.env"),
        ),
    ];
}

function instanceDraft(
    reader: TuiDomainReader,
    instanceName: string,
): Record<string, JsonValue> {
    const entries = reader.config.view?.instances;
    const existing = Array.isArray(entries)
        ? entries.find((entry) => asRecord(entry)?.name === instanceName)
        : undefined;
    const record = asRecord(existing);

    return record === undefined
        ? {
              enabled: true,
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
              provider: "local",
              security: { mode: "disabled" },
              workspace: { enabled: false },
          }
        : toTuiInstanceEditorRecord(record);
}

function comparableInstanceDraft(
    value: Record<string, JsonValue>,
): Record<string, JsonValue> {
    return normalizeTuiInstanceEditorRecord(value);
}

function stringValue(value: JsonValue | undefined, fallback: string): string {
    return value === undefined ? fallback : String(value);
}

function remoteFieldLine(value: JsonValue | undefined) {
    if (value === undefined) {
        return editableLine(
            "security.remote",
            "security.remote",
            "",
            "  (default: *)",
        );
    }
    if (Array.isArray(value) && value.length === 0) {
        return editableLine(
            "security.remote",
            "security.remote",
            "",
            "  (disabled; comma-separated list)",
        );
    }
    return fieldLine("security.remote", "security.remote", value);
}

function formatRemoteSummary(value: JsonValue | undefined): string {
    if (value === undefined || value === "*") return "*";
    if (value === false) return "none";
    if (Array.isArray(value)) {
        if (value.length === 0) return "none";
        if (value.includes("*")) return "*";
        return value.map((entry) => String(entry)).join(",");
    }
    if (typeof value === "string") {
        const trimmed = value.trim();
        if (trimmed.length === 0 || trimmed.toLowerCase() === "false") {
            return "none";
        }
        return trimmed;
    }
    return String(value);
}

function tagSummaryEntries(
    value: JsonValue | undefined,
): Array<[string, string]> {
    if (Array.isArray(value)) {
        const items = value
            .filter((entry): entry is string => typeof entry === "string")
            .map((entry) => entry.trim())
            .filter((entry) => entry.length > 0);
        return items.length === 0 ? [] : [["tags", items.join(",")]];
    }
    if (typeof value === "string") {
        const items = value
            .split(",")
            .map((entry) => entry.trim())
            .filter((entry) => entry.length > 0);
        return items.length === 0 ? [] : [["tags", items.join(",")]];
    }
    return [];
}

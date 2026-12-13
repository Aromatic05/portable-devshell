import {
    findOfficialExtensionById,
    isBuiltinExtensionId,
    OFFICIAL_EXTENSION_CATALOG,
} from "@portable-devshell/shared";
import type { BoxModel } from "../../layout/Box.js";
import type { TuiDomainReader } from "../../app/control/Reader.js";
import type { TuiPageId } from "../../state/Ui.js";
import type { TuiAppState } from "../../state/store/Model.js";
import { buildAuditPageBoxes } from "./activity/audit/List.js";
import { buildConfigPageBoxes } from "./instance/Config.js";
import { buildConnectionsPageBoxes } from "./instance/connection/Overview.js";
import { buttonLine } from "../component/Editor.js";
import { buildHelpPageBoxes } from "./Help.js";
import { buildInstancesPageBoxes } from "./instance/Instances.js";
import { buildGoalsPageBoxes } from "./workflow/Goals.js";
import { makeBox } from "./Support.js";
import { currentTuiRoute } from "../../state/route/State.js";

export function buildBoxesForPage(
    state: TuiAppState,
    reader: TuiDomainReader,
    page: TuiPageId,
    instanceName: string | undefined,
): BoxModel[] {
    const boxes = buildUnfilteredBoxes(state, reader, page, instanceName);
    if (
        page !== "instances" &&
        page !== "goals" &&
        page !== "config" &&
        page !== "extensions" &&
        page !== "audit"
    ) {
        return boxes;
    }

    const query = state.ui.searchQueries[page] ?? "";
    if (query.trim().length === 0) return boxes;
    const filtered =
        page === "audit"
            ? filterAuditBoxes(boxes, query)
            : filterBoxes(boxes, query);
    return [
        filterStatusBox(
            state,
            page,
            instanceName,
            query,
            filtered.length,
            boxes.length,
        ),
        ...filtered,
    ];
}

function buildUnfilteredBoxes(
    state: TuiAppState,
    reader: TuiDomainReader,
    page: TuiPageId,
    instanceName: string | undefined,
): BoxModel[] {
    switch (page) {
        case "overview":
            return [];
        case "help":
            return buildHelpPageBoxes(state);
        case "instances":
            return buildInstancesPageBoxes(state, reader);
        case "goals":
            return instanceName === undefined
                ? []
                : buildGoalsPageBoxes(state, reader, instanceName);
        case "config":
            return instanceName === undefined
                ? []
                : buildConfigPageBoxes(state, reader, instanceName);
        case "connections":
            return buildConnectionsPageBoxes(state, reader, instanceName);
        case "messages":
            return [];
        case "audit":
            return instanceName === undefined
                ? []
                : buildAuditPageBoxes(state, reader, instanceName);
        case "extensions":
            return buildExtensionPageBoxes(state, reader);
        case "terminal":
            return [];
    }
}

function buildExtensionPageBoxes(
    state: TuiAppState,
    reader: TuiDomainReader,
): BoxModel[] {
    const route = currentTuiRoute(state);
    if (route.page !== "extensions") return [];
    if (route.view === "list") {
        const boxes: BoxModel[] = reader.extension.tuiPages.map((page) =>
            makeBox(state, "extensions", undefined, {
                detailLines: [],
                id: `extension:${page.id}`,
                primaryRoute: {
                    page: "extensions",
                    pageId: page.id,
                    view: "page",
                },
                searchText: `${page.extensionId} ${page.id} ${page.title}`,
                summaryLines: [`extension page · ${page.extensionId}`],
                title: page.title,
            }),
        );

        const installedIds = new Set(
            reader.extension.extensions.map((record) => record.id),
        );
        const sortedInstalled = [...reader.extension.extensions].sort(
            (left, right) => {
                const leftBuiltin = isBuiltinExtensionId(left.id) ? 1 : 0;
                const rightBuiltin = isBuiltinExtensionId(right.id) ? 1 : 0;
                if (leftBuiltin !== rightBuiltin) return leftBuiltin - rightBuiltin;
                return left.id.localeCompare(right.id);
            },
        );

        for (const record of sortedInstalled) {
            const builtin = isBuiltinExtensionId(record.id);
            const catalog = findOfficialExtensionById(record.id);
            const statusLabel = !record.enabled
                ? "disabled"
                : record.state === "installed"
                  ? "ready (lazy)"
                  : record.state;
            const boxStatus =
                record.failure !== undefined || record.state === "failed"
                    ? ("failed" as const)
                    : !record.enabled
                      ? ("disabled" as const)
                      : ("ready" as const);
            const detailLines: Array<
                | string
                | {
                      id: string;
                      text: string;
                      tone?: "accent" | "danger" | "muted" | "normal" | "success" | "warning";
                  }
            > = [
                `Type               ${builtin ? "built-in" : "optional"}`,
                `Version            ${record.version ?? "-"}`,
                `Status             ${statusLabel}`,
                ...(record.selectedGeneration === undefined
                    ? []
                    : [`Generation         ${record.selectedGeneration}`]),
                ...(record.lastKnownGoodGeneration === undefined
                    ? []
                    : [`Last Good          ${record.lastKnownGoodGeneration}`]),
                ...(catalog?.runtime.kind === "on-demand"
                    ? [`Runtime            on-demand (${catalog.runtime.prepareCommand})`]
                    : catalog?.runtime.kind === "release-tarball"
                      ? ["Runtime            auto (release tarball)"]
                      : []),
                ...(record.failure === undefined
                    ? []
                    : [
                          {
                              id: `failure:${record.id}`,
                              text: `Failure            ${record.failure.message}`,
                              tone: "danger" as const,
                          },
                      ]),
            ];
            if (record.enabled) {
                detailLines.push(
                    buttonLine(`ext.manage:reload:${record.id}`, "Reload"),
                );
                if (record.id !== "comment") {
                    detailLines.push(
                        buttonLine(`ext.manage:disable:${record.id}`, "Disable"),
                    );
                }
            } else {
                detailLines.push(
                    buttonLine(`ext.manage:enable:${record.id}`, "Enable"),
                );
            }
            if (!builtin) {
                detailLines.push({
                    id: `button:ext.manage:remove:${record.id}`,
                    text: "[ Remove ]",
                    tone: "danger" as const,
                });
                detailLines.push({
                    id: `button:ext.manage:purge:${record.id}`,
                    text: "[ Remove + Purge Data ]",
                    tone: "danger" as const,
                });
            }

            boxes.push(
                makeBox(state, "extensions", undefined, {
                    detailLines,
                    id: `ext-manage:${record.id}`,
                    searchText: [
                        record.id,
                        record.name ?? "",
                        catalog?.name ?? "",
                        catalog?.description ?? "",
                        builtin ? "builtin built-in" : "optional",
                        statusLabel,
                        record.failure?.message ?? "",
                    ].join(" "),
                    status: boxStatus,
                    summaryLines: [
                        `${builtin ? "built-in" : "optional"}  v${record.version ?? "-"}  ${statusLabel}${
                            record.failure === undefined
                                ? ""
                                : `  ERR: ${record.failure.message}`
                        }`,
                    ],
                    title: `${record.name ?? catalog?.name ?? record.id} (${record.id})`,
                }),
            );
        }

        for (const entry of OFFICIAL_EXTENSION_CATALOG) {
            if (installedIds.has(entry.id)) continue;
            const runtimeDesc =
                entry.runtime.kind === "release-tarball"
                    ? "auto (release tarball)"
                    : entry.runtime.kind === "on-demand"
                      ? `on-demand (${entry.runtime.prepareCommand})`
                      : "none";
            boxes.push(
                makeBox(state, "extensions", undefined, {
                    detailLines: [
                        `Category           ${entry.category}`,
                        `Surfaces           ${entry.surfaces.join(", ")}`,
                        `Runtime            ${runtimeDesc}`,
                        `Summary            ${entry.description}`,
                        buttonLine(
                            `ext.manage:install:${entry.id}`,
                            "Install from Release",
                        ),
                    ],
                    id: `ext-catalog:${entry.id}`,
                    searchText: `${entry.id} ${entry.name} ${entry.description} available catalog`,
                    status: "normal",
                    summaryLines: [`available  ${entry.description}`],
                    title: `${entry.name} (${entry.id})`,
                }),
            );
        }

        return boxes;
    }
    const snapshot = reader.extension.tuiSnapshots.get(route.pageId);
    if (snapshot === undefined) return [];
    return snapshot.items.map((item) =>
        makeBox(state, "extensions", undefined, {
            detailLines: [
                ...(item.detail ?? []).map((line) => ({
                    id: `detail:${line.text}`,
                    text: line.text,
                    tone: line.tone,
                })),
                ...(item.actions ?? []).map((action) => ({
                    id: `button:extension.action:${action.id}`,
                    text: `[ ${action.label} ]`,
                    tone: action.tone === "danger" ? ("danger" as const) : ("accent" as const),
                })),
            ],
            id: item.id,
            searchText: [
                item.title,
                ...item.summary.map((line) => line.text),
                ...(item.detail ?? []).map((line) => line.text),
            ].join(" "),
            status: item.status,
            summaryLines: item.summary.map((line) => line.text),
            title: item.title,
        }),
    );
}

function filterStatusBox(
    state: TuiAppState,
    page: "instances" | "goals" | "config" | "extensions" | "audit",
    instanceName: string | undefined,
    query: string,
    visible: number,
    total: number,
): BoxModel {
    return makeBox(state, page, instanceName, {
        detailLines: [
            `Query              ${query}`,
            `Visible            ${visible}`,
            `Total              ${total}`,
            ...(page === "audit"
                ? [
                      "Syntax             status: risk: source: tool: workspace: after: before:",
                  ]
                : []),
            buttonLine("clear-filter", "Clear Filter"),
        ],
        id: `${page}-filter-status`,
        status: "warning",
        summaryLines: [`filter=${query}  visible=${visible}/${total}`],
        title: "Active Filter",
    });
}

function filterBoxes(boxes: BoxModel[], query: string): BoxModel[] {
    const normalized = query.trim().toLowerCase();
    return boxes.filter((box) => searchableText(box).includes(normalized));
}

function filterAuditBoxes(boxes: BoxModel[], query: string): BoxModel[] {
    const tokens = query.trim().split(/\s+/u).filter(Boolean);
    return boxes.filter((box) => {
        const text = searchableText(box);
        const timestamps = [...text.matchAll(/\d{4}-\d{2}-\d{2}T[^\s]+/gu)].map(
            (match) => match[0]!,
        );
        return tokens.every((token) => {
            const separator = token.indexOf(":");
            if (separator <= 0) return text.includes(token.toLowerCase());
            const field = token.slice(0, separator).toLowerCase();
            const value = token.slice(separator + 1).toLowerCase();
            if (field === "after")
                return timestamps.some(
                    (timestamp) => timestamp >= token.slice(separator + 1),
                );
            if (field === "before")
                return timestamps.some(
                    (timestamp) => timestamp <= token.slice(separator + 1),
                );
            if (field === "workspace") {
                return text.includes(`workspace ${value}`);
            }
            if (
                field === "status" ||
                field === "risk" ||
                field === "source" ||
                field === "tool"
            ) {
                return (
                    text.includes(`${field} ${value}`) ||
                    text.includes(`${field}=${value}`) ||
                    text.includes(`· ${value}`)
                );
            }
            return text.includes(token.toLowerCase());
        });
    });
}

function searchableText(box: BoxModel): string {
    return [
        box.title,
        box.searchText ?? "",
        ...box.collapsedLines.map((line) => line.text),
        ...box.expandedLines.map((line) => line.text),
    ]
        .join("\n")
        .toLowerCase();
}

import {
    findOfficialExtensionById,
    isBuiltinExtensionId,
    OFFICIAL_EXTENSION_CATALOG,
    type CliCommandDescriptor,
    type ExtensionRemoveResult,
    type ExtensionRuntimeRecord,
    type OfficialExtensionCatalogEntry,
} from "@portable-devshell/shared";

export function renderExtensionUsage(): string {
    return [
        "Usage:",
        "  devshell extension catalog [--json]",
        "  devshell extension list [--json]",
        "  devshell extension install <name|bundle|product-dir> [--version <tag>] [--instance <name>] [--no-runtime] [--prepare-runtime]",
        "  devshell extension update [name|bundle|product-dir] [--version <tag>] [--instance <name>] [--no-runtime] [--prepare-runtime]",
        "  devshell extension inspect <extensionId>",
        "  devshell extension enable <extensionId>",
        "  devshell extension disable <extensionId> [--cascade]",
        "  devshell extension reload <extensionId>",
        "  devshell extension remove <extensionId> [--purge] [--yes]",
        "",
        "Official extension names: agent, web, computer, browser.",
        "When installing by official name or from a product directory, matching runtimes",
        "are installed onto the default/local instance automatically unless --no-runtime is passed.",
        "For browser, run `devshell browser runtime prepare` (or pass --prepare-runtime) to fetch Chromium on demand.",
        "Installed Extension commands use `devshell <extension-id> [args...]`.",
    ].join("\n");
}

export function renderExtensionCommandUsage(
    command: CliCommandDescriptor,
): string {
    return [
        command.title,
        "",
        "Usage:",
        `  devshell ${command.usage ?? command.id}`,
        ...(command.summary === undefined ? [] : ["", command.summary]),
        "",
        `Extension: ${command.extensionId}`,
    ].join("\n");
}

export function formatExtensionStatus(record: ExtensionRuntimeRecord): string {
    if (!record.enabled) return "disabled";
    if (record.state === "installed") return "ready (lazy)";
    return record.state;
}

export function renderExtensionList(
    records: readonly ExtensionRuntimeRecord[],
): string {
    if (records.length === 0) {
        return [
            "No extensions installed.",
            'Run "devshell extension catalog" to browse official extensions.',
            "",
        ].join("\n");
    }

    const optional = records.filter((record) => !isBuiltinExtensionId(record.id));
    const builtin = records.filter((record) => isBuiltinExtensionId(record.id));
    const lines: string[] = [];

    lines.push("Installed Extensions:");
    if (optional.length === 0) {
        lines.push(
            '  (none) — run "devshell extension catalog" to see official extensions',
        );
    } else {
        lines.push(...formatExtensionTable(optional));
    }

    if (builtin.length > 0) {
        lines.push("");
        lines.push("Built-in Extensions:");
        lines.push(...formatExtensionTable(builtin));
    }

    const failed = records.filter((record) => record.failure !== undefined);
    if (failed.length > 0) {
        lines.push("");
        lines.push("Failures:");
        for (const record of failed) {
            lines.push(`  ${record.id}: ${record.failure!.message}`);
        }
    }

    return `${lines.join("\n")}\n`;
}

export interface ExtensionCatalogRow {
    readonly category: OfficialExtensionCatalogEntry["category"];
    readonly description: string;
    readonly id: OfficialExtensionCatalogEntry["id"];
    readonly installed: boolean;
    readonly name: string;
    readonly runtime: OfficialExtensionCatalogEntry["runtime"];
    readonly status: string;
    readonly surfaces: OfficialExtensionCatalogEntry["surfaces"];
    readonly version?: string;
}

export function buildExtensionCatalogRows(
    installedRecords: readonly ExtensionRuntimeRecord[],
): ExtensionCatalogRow[] {
    const byId = new Map(installedRecords.map((record) => [record.id, record]));
    return OFFICIAL_EXTENSION_CATALOG.map((entry) => {
        const record = byId.get(entry.id);
        return {
            category: entry.category,
            description: entry.description,
            id: entry.id,
            installed: record !== undefined,
            name: entry.name,
            runtime: entry.runtime,
            status: record === undefined ? "available" : formatExtensionStatus(record),
            surfaces: entry.surfaces,
            ...(record?.version === undefined ? {} : { version: record.version }),
        };
    });
}

export function renderExtensionCatalog(
    installedRecords: readonly ExtensionRuntimeRecord[],
): string {
    const rows = buildExtensionCatalogRows(installedRecords);
    const idWidth = Math.max(2, ...rows.map((row) => row.id.length));
    const statusWidth = Math.max(6, ...rows.map((row) => row.status.length));
    const runtimeLabel = (row: ExtensionCatalogRow): string =>
        row.runtime.kind === "none"
            ? "none"
            : row.runtime.kind === "release-tarball"
              ? "auto"
              : "on-demand";
    const runtimeWidth = Math.max(
        7,
        ...rows.map((row) => runtimeLabel(row).length),
    );

    const lines: string[] = [
        "Official Extensions:",
        `  ${"ID".padEnd(idWidth)}  ${"STATUS".padEnd(statusWidth)}  ${"RUNTIME".padEnd(runtimeWidth)}  DESCRIPTION`,
    ];
    for (const row of rows) {
        lines.push(
            `  ${row.id.padEnd(idWidth)}  ${row.status.padEnd(statusWidth)}  ${runtimeLabel(row).padEnd(runtimeWidth)}  ${row.description}`,
        );
    }
    lines.push("");
    lines.push("Install: devshell extension install <id>");
    lines.push("Update:  devshell extension update [id]");
    return `${lines.join("\n")}\n`;
}

export function renderExtensionInspect(record: ExtensionRuntimeRecord): string {
    const catalog = findOfficialExtensionById(record.id);
    const kind = isBuiltinExtensionId(record.id) ? "built-in" : "optional";
    const lines: string[] = [
        `${record.name ?? catalog?.name ?? record.id} (${record.id})`,
        `  Type:        ${kind}`,
        `  Version:     ${record.version ?? "-"}`,
        `  Status:      ${formatExtensionStatus(record)}`,
        `  Enabled:     ${record.enabled ? "yes" : "no"}`,
    ];
    if (record.selectedGeneration !== undefined) {
        lines.push(`  Generation:  ${record.selectedGeneration}`);
    }
    if (record.activeGeneration !== undefined) {
        lines.push(`  Active Gen:  ${record.activeGeneration}`);
    }
    if (record.lastKnownGoodGeneration !== undefined) {
        lines.push(`  Last Good:   ${record.lastKnownGoodGeneration}`);
    }
    if (record.retired.length > 0) {
        lines.push(`  Retired:     ${record.retired.length}`);
    }
    if (catalog !== undefined) {
        lines.push(`  Surfaces:    ${catalog.surfaces.join(", ")}`);
        if (catalog.runtime.kind === "release-tarball") {
            lines.push("  Runtime:     auto (release tarball)");
        } else if (catalog.runtime.kind === "on-demand") {
            lines.push(
                `  Runtime:     on-demand (${catalog.runtime.prepareCommand})`,
            );
        }
    }
    if (record.failure !== undefined) {
        lines.push("");
        lines.push("Failure:");
        lines.push(`  ${record.failure.message}`);
    }
    return `${lines.join("\n")}\n`;
}

export interface ExtensionInstallOutcome {
    readonly record: ExtensionRuntimeRecord;
    readonly runtimeInstall?: {
        readonly directory?: string;
        readonly hint?: string;
        readonly instance?: string;
        readonly reason?: string;
        readonly result?: unknown;
        readonly status: "installed" | "on-demand" | "skipped";
    };
}

export function renderExtensionInstallOutcome(
    outcome: ExtensionInstallOutcome,
    verb: "Installed" | "Updated" = "Installed",
): string {
    const { record, runtimeInstall } = outcome;
    const versionSuffix = record.version ? ` v${record.version}` : "";
    const lines: string[] = [
        `${verb} extension "${record.id}"${versionSuffix} (${formatExtensionStatus(record)}).`,
    ];
    if (runtimeInstall !== undefined) {
        if (runtimeInstall.status === "installed") {
            const target = runtimeInstall.instance
                ? ` on instance "${runtimeInstall.instance}"`
                : " on default instance";
            lines.push(`  Runtime: installed${target}.`);
        } else if (runtimeInstall.status === "on-demand") {
            lines.push("  Runtime: not downloaded yet (on-demand).");
            if (runtimeInstall.hint) {
                lines.push(`  Next:    ${runtimeInstall.hint}`);
            }
        } else {
            lines.push(
                `  Runtime: skipped${runtimeInstall.reason ? ` (${runtimeInstall.reason})` : ""}.`,
            );
            if (runtimeInstall.hint) {
                lines.push(`  Next:    ${runtimeInstall.hint}`);
            }
        }
    }
    if (record.failure !== undefined) {
        lines.push(`  Failure: ${record.failure.message}`);
    } else if (runtimeInstall?.status !== "on-demand" && runtimeInstall?.status !== "skipped") {
        lines.push(`  Next:    devshell ${record.id} --help`);
    }
    return `${lines.join("\n")}\n`;
}

export function renderExtensionLifecycleAction(
    action: "disabled" | "enabled" | "reloaded",
    record: ExtensionRuntimeRecord,
): string {
    const label = action[0]!.toUpperCase() + action.slice(1);
    const lines = [
        `${label} extension "${record.id}" (${formatExtensionStatus(record)}).`,
    ];
    if (record.failure !== undefined) {
        lines.push(`  Failure: ${record.failure.message}`);
    }
    return `${lines.join("\n")}\n`;
}

export function renderExtensionRemoveResult(
    result: ExtensionRemoveResult,
): string {
    return result.purged
        ? `Removed extension "${result.id}" and purged stored data and secrets.\n`
        : `Removed extension "${result.id}".\n`;
}

function formatExtensionTable(
    records: readonly ExtensionRuntimeRecord[],
): string[] {
    const idWidth = Math.max(2, ...records.map((record) => record.id.length));
    const versionWidth = Math.max(
        1,
        ...records.map((record) => (record.version ?? "-").length),
    );
    const statusWidth = Math.max(
        6,
        ...records.map((record) => formatExtensionStatus(record).length),
    );
    return records.map((record) => {
        const version = record.version ?? "-";
        const status = formatExtensionStatus(record);
        const note =
            record.failure !== undefined
                ? `  — ${truncate(record.failure.message, 60)}`
                : "";
        return `  ${record.id.padEnd(idWidth)}  ${version.padEnd(versionWidth)}  ${status.padEnd(statusWidth)}${note}`;
    });
}

function truncate(value: string, maxLength: number): string {
    const singleLine = value.replace(/\s+/gu, " ").trim();
    if (singleLine.length <= maxLength) return singleLine;
    return `${singleLine.slice(0, maxLength - 1)}…`;
}

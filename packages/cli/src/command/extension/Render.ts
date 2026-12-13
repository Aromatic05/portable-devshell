import type {
    CliCommandDescriptor,
    ExtensionRuntimeRecord,
} from "@portable-devshell/shared";

export function renderExtensionUsage(): string {
    return [
        "Usage:",
        "  devshell extension install <bundle-or-product-dir> [--instance <name>] [--no-runtime]",
        "  devshell extension update <bundle-or-product-dir> [--instance <name>] [--no-runtime]",
        "  devshell extension remove <extensionId> [--purge]",
        "  devshell extension list [--json]",
        "  devshell extension inspect <extensionId>",
        "  devshell extension enable <extensionId>",
        "  devshell extension disable <extensionId> [--cascade]",
        "  devshell extension reload <extensionId>",
        "",
        "When installing a product directory containing extension/ and runtime/, the matching",
        "runtime is installed automatically onto the default/local instance unless --no-runtime is passed.",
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

export function renderExtensionList(
    records: readonly ExtensionRuntimeRecord[],
): string {
    if (records.length === 0) return "no extensions\n";
    return `${records
        .map((record) =>
            [
                record.id,
                record.version ?? "-",
                record.enabled ? record.state : "disabled",
            ].join("\t"),
        )
        .join("\n")}\n`;
}

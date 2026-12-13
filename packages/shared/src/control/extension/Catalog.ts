export type OfficialExtensionId = "agent" | "browser" | "computer" | "web";

export type OfficialReleaseTarget =
    | "darwin-arm64"
    | "darwin-x64"
    | "linux-arm64"
    | "linux-x64"
    | "windows-arm64"
    | "windows-x64";

export type OfficialExtensionSurface = "cli" | "skill" | "tui" | "web";

export type OfficialExtensionRuntimeDelivery =
    | { readonly kind: "none" }
    | {
          readonly assetPrefix: string;
          readonly kind: "release-tarball";
          readonly targets: readonly OfficialReleaseTarget[];
      }
    | {
          readonly kind: "on-demand";
          readonly prepareCommand: string;
          readonly requirements: readonly string[];
      };

export interface OfficialExtensionCatalogEntry {
    readonly aliases?: readonly string[];
    readonly bundleAsset: string;
    readonly category: "automation" | "coding" | "research";
    readonly cliCommand: string;
    readonly description: string;
    readonly id: OfficialExtensionId;
    readonly name: string;
    readonly optionalDependencies?: readonly OfficialExtensionId[];
    readonly runtime: OfficialExtensionRuntimeDelivery;
    readonly surfaces: readonly OfficialExtensionSurface[];
}

export const DEFAULT_OFFICIAL_RELEASE_REPOSITORY =
    "Aromatic05/portable-devshell";

export const OFFICIAL_RELEASE_TARGETS: readonly OfficialReleaseTarget[] =
    Object.freeze([
        "linux-x64",
        "linux-arm64",
        "darwin-x64",
        "darwin-arm64",
        "windows-x64",
        "windows-arm64",
    ]);

export const BUILTIN_EXTENSION_IDS: readonly string[] = Object.freeze([
    "access",
    "artifact",
    "comment",
    "direnv",
    "instance",
    "mcp",
    "recall",
    "secret",
    "skill",
    "storage",
]);

const BUILTIN_EXTENSION_SET = new Set<string>(BUILTIN_EXTENSION_IDS);

export const OFFICIAL_EXTENSION_CATALOG: readonly OfficialExtensionCatalogEntry[] =
    Object.freeze([
        Object.freeze<OfficialExtensionCatalogEntry>({
            bundleAsset: "portable-devshell-agent.dsext",
            category: "coding",
            cliCommand: "agent",
            description:
                "Run and manage coding agent providers with dedicated WebUI and TUI surfaces.",
            id: "agent",
            name: "Agent",
            runtime: Object.freeze({ kind: "none" }),
            surfaces: Object.freeze(["cli", "tui", "web"]),
        }),
        Object.freeze<OfficialExtensionCatalogEntry>({
            aliases: Object.freeze(["web-research"]),
            bundleAsset: "portable-devshell-web.dsext",
            category: "research",
            cliCommand: "web",
            description:
                "Search the web, fetch pages/PDFs into directory artifacts, and research repositories.",
            id: "web",
            name: "Web Research",
            optionalDependencies: Object.freeze(["browser"]),
            runtime: Object.freeze({
                assetPrefix: "portable-devshell-web-runtime",
                kind: "release-tarball",
                targets: OFFICIAL_RELEASE_TARGETS,
            }),
            surfaces: Object.freeze(["cli", "skill"]),
        }),
        Object.freeze<OfficialExtensionCatalogEntry>({
            aliases: Object.freeze(["computer-use"]),
            bundleAsset: "portable-devshell-computer.dsext",
            category: "automation",
            cliCommand: "computer",
            description:
                "Observe and operate graphical desktops via accessibility tree and screenshot fallback.",
            id: "computer",
            name: "Computer Use",
            runtime: Object.freeze({
                assetPrefix: "portable-devshell-computer-runtime",
                kind: "release-tarball",
                targets: OFFICIAL_RELEASE_TARGETS,
            }),
            surfaces: Object.freeze(["cli", "skill", "web"]),
        }),
        Object.freeze<OfficialExtensionCatalogEntry>({
            aliases: Object.freeze(["playwright"]),
            bundleAsset: "portable-devshell-browser.dsext",
            category: "automation",
            cliCommand: "browser",
            description:
                "Operate Playwright browser sessions with persistent profiles and interactive snapshots.",
            id: "browser",
            name: "Browser",
            runtime: Object.freeze({
                kind: "on-demand",
                prepareCommand: "devshell browser runtime prepare",
                requirements: Object.freeze([
                    "npm on PATH (downloads pinned @playwright/cli and Chromium headless shell)",
                ]),
            }),
            surfaces: Object.freeze(["cli", "skill", "web"]),
        }),
    ]);

export function isBuiltinExtensionId(id: string): boolean {
    return BUILTIN_EXTENSION_SET.has(id);
}

export function findOfficialExtensionById(
    id: string,
): OfficialExtensionCatalogEntry | undefined {
    return OFFICIAL_EXTENSION_CATALOG.find((entry) => entry.id === id);
}

export function findOfficialExtension(
    nameOrAlias: string,
): OfficialExtensionCatalogEntry | undefined {
    const normalized = nameOrAlias.trim().toLowerCase();
    if (!normalized) return undefined;
    return OFFICIAL_EXTENSION_CATALOG.find(
        (entry) =>
            entry.id === normalized ||
            entry.aliases?.includes(normalized) === true,
    );
}

export function resolveOfficialReleaseTarget(
    platform: string,
    arch: string,
): OfficialReleaseTarget | undefined {
    const os =
        platform === "win32" || platform === "windows"
            ? "windows"
            : platform === "darwin" || platform === "macos"
              ? "darwin"
              : platform === "linux"
                ? "linux"
                : undefined;
    const cpu =
        arch === "x64" || arch === "x86_64"
            ? "x64"
            : arch === "arm64" || arch === "aarch64"
              ? "arm64"
              : undefined;
    if (os === undefined || cpu === undefined) return undefined;
    return `${os}-${cpu}`;
}

export interface OfficialReleaseUrlOptions {
    readonly baseUrl?: string;
    readonly repository?: string;
    readonly version?: string;
}

export function normalizeReleaseTag(version: string): string {
    const trimmed = version.trim();
    if (!trimmed || trimmed === "latest") return "latest";
    return trimmed.startsWith("v") ? trimmed : `v${trimmed}`;
}

export function resolveOfficialReleaseBaseUrl(
    options: OfficialReleaseUrlOptions = {},
): string {
    const explicitBase = options.baseUrl?.trim();
    if (explicitBase) {
        return explicitBase.replace(/\/+$/u, "");
    }
    const repository =
        options.repository?.trim() || DEFAULT_OFFICIAL_RELEASE_REPOSITORY;
    const tag = normalizeReleaseTag(options.version ?? "latest");
    if (tag === "latest") {
        return `https://github.com/${repository}/releases/latest/download`;
    }
    return `https://github.com/${repository}/releases/download/${encodeURIComponent(tag)}`;
}

export function officialExtensionBundleAssetUrl(
    entry: OfficialExtensionCatalogEntry,
    options: OfficialReleaseUrlOptions = {},
): { readonly assetName: string; readonly checksumUrl: string; readonly url: string } {
    const base = resolveOfficialReleaseBaseUrl(options);
    const url = `${base}/${entry.bundleAsset}`;
    return {
        assetName: entry.bundleAsset,
        checksumUrl: `${url}.sha256`,
        url,
    };
}

export function officialExtensionRuntimeAssetUrl(
    entry: OfficialExtensionCatalogEntry,
    target: OfficialReleaseTarget,
    options: OfficialReleaseUrlOptions = {},
):
    | { readonly assetName: string; readonly checksumUrl: string; readonly url: string }
    | undefined {
    if (entry.runtime.kind !== "release-tarball") return undefined;
    if (!entry.runtime.targets.includes(target)) return undefined;
    const assetName = `${entry.runtime.assetPrefix}-${target}.tar.gz`;
    const base = resolveOfficialReleaseBaseUrl(options);
    const url = `${base}/${assetName}`;
    return {
        assetName,
        checksumUrl: `${url}.sha256`,
        url,
    };
}

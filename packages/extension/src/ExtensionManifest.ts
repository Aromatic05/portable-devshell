import {
    EXTENSION_CAPABILITY_IDS,
    type ExtensionCapability,
} from "./ExtensionCapability.js";
import type {
    ExtensionJsonValue,
    ExtensionPointDeclaration,
} from "./ExtensionCore.js";

import type { SecretVisibility } from "./domain/secret.js";

export const EXTENSION_API_VERSION = "5.2.0";
export const EXTENSION_MANIFEST_SCHEMA_VERSION = "1.4.0";

export type ExtensionCoreConfigAccess = "read" | "read-write";

export interface ExtensionConfigDeclaration {
    readonly coreAccess?: Readonly<Record<string, ExtensionCoreConfigAccess>>;
    readonly default?: Readonly<Record<string, ExtensionJsonValue>>;
    readonly schema?: boolean | Readonly<Record<string, ExtensionJsonValue>>;
}

export interface ExtensionSecretSlotDeclaration {
    readonly key: string;
    readonly optional?: boolean;
    readonly summary: string;
    readonly visibility?: SecretVisibility;
}

export interface ExtensionSecretsDeclaration {
    readonly slots: readonly ExtensionSecretSlotDeclaration[];
}

export type ExtensionActivationPolicy = "eager" | "lazy";

export interface ExtensionManifest {
    activation: ExtensionActivationPolicy;
    apiVersion: string;
    capabilities: readonly ExtensionCapability[];
    config?: ExtensionConfigDeclaration;
    entry: string;
    /** Required sibling Extensions and compatible semver ranges. */
    extensionDependencies?: Readonly<Record<string, string>>;
    /** Static declarations keyed by stable domain-owned Extension Point id. */
    extensions: Readonly<Record<string, readonly ExtensionPointDeclaration[]>>;
    /** Bare package roots and compatible versions accepted from the host's shared dependency tree. */
    hostDependencies: Readonly<Record<string, string>>;
    id: string;
    /** Opt-in lazy runtime eviction. Only use for reactivatable Extensions with no unleased background state. */
    idleTimeoutMs?: number;
    name: string;
    /** Optional sibling Extensions and compatible semver ranges for graceful degradation. */
    optionalExtensionDependencies?: Readonly<Record<string, string>>;
    schemaVersion: string;
    /** Static metadata describing persistent Secret slots consumed by this Extension. */
    secrets?: ExtensionSecretsDeclaration;
    version: string;
}

const capabilities = new Set<ExtensionCapability>(EXTENSION_CAPABILITY_IDS);

export function parseExtensionManifest(value: unknown): ExtensionManifest {
    if (!isRecord(value))
        throw new TypeError("Extension manifest must be an object.");

    const schemaVersion = readCompatibilityVersion(
        value.schemaVersion,
        "schemaVersion",
    );
    assertCompatibleVersion(
        schemaVersion,
        EXTENSION_MANIFEST_SCHEMA_VERSION,
        "schemaVersion",
    );
    assertOnlyKeys(value, [
        "activation",
        "apiVersion",
        "capabilities",
        "config",
        "entry",
        "extensionDependencies",
        "extensions",
        "hostDependencies",
        "id",
        "idleTimeoutMs",
        "name",
        "optionalExtensionDependencies",
        "schemaVersion",
        "secrets",
        "version",
    ]);

    const apiVersion = readCompatibilityVersion(value.apiVersion, "apiVersion");
    assertCompatibleVersion(apiVersion, EXTENSION_API_VERSION, "apiVersion");
    const activation = readActivationPolicy(value.activation);
    const idleTimeoutMs = value.idleTimeoutMs;
    if (idleTimeoutMs !== undefined && (
        activation !== "lazy" || typeof idleTimeoutMs !== "number" ||
        !Number.isSafeInteger(idleTimeoutMs) || idleTimeoutMs < 1 || idleTimeoutMs > 0x7fff_ffff
    )) throw new TypeError("Extension manifest idleTimeoutMs requires lazy activation and a positive timer interval in milliseconds.");
    if (idleTimeoutMs !== undefined && compareSemVer(parseSemVer(schemaVersion, "schemaVersion"), parseSemVer("1.2.0", "schemaVersion")) < 0)
        throw new TypeError("Extension manifest idleTimeoutMs requires schemaVersion 1.2.0 or newer.");
    const id = readLocalId(value.id, "id");
    const entry = readString(value.entry, "entry");
    if (
        entry.startsWith("/") ||
        entry.startsWith("\\") ||
        entry.split(/[\\/]/u).includes("..")
    ) {
        throw new TypeError(
            "Extension entry must be a relative path inside its generation directory.",
        );
    }
    const capabilityValues = value.capabilities;
    if (!Array.isArray(capabilityValues))
        throw new TypeError("Extension capabilities must be an array.");
    const parsedCapabilities = capabilityValues.map((candidate) => {
        if (
            typeof candidate !== "string" ||
            !capabilities.has(candidate as ExtensionCapability)
        ) {
            throw new TypeError(
                `Unknown Extension capability: ${String(candidate)}.`,
            );
        }
        return candidate as ExtensionCapability;
    });
    if (new Set(parsedCapabilities).size !== parsedCapabilities.length) {
        throw new TypeError(
            "Extension capabilities must not contain duplicates.",
        );
    }
    const config =
        value.config !== undefined ? readConfig(value.config) : undefined;
    const hasCoreConfigCapability = parsedCapabilities.includes("config.core");
    const hasCoreConfigScope = config?.coreAccess !== undefined;
    if (hasCoreConfigCapability !== hasCoreConfigScope) {
        throw new TypeError(
            "Extension config.core capability and config.coreAccess scope must be declared together.",
        );
    }
    const secrets =
        value.secrets !== undefined ? readSecrets(value.secrets) : undefined;
    if (
        secrets !== undefined &&
        compareSemVer(
            parseSemVer(schemaVersion, "schemaVersion"),
            parseSemVer("1.3.0", "schemaVersion"),
        ) < 0
    ) {
        throw new TypeError(
            "Extension manifest secrets requires schemaVersion 1.3.0 or newer.",
        );
    }
    const extensionDependencies =
        value.extensionDependencies !== undefined
            ? readExtensionDependencies(
                  value.extensionDependencies,
                  "extensionDependencies",
                  id,
              )
            : undefined;
    const optionalExtensionDependencies =
        value.optionalExtensionDependencies !== undefined
            ? readExtensionDependencies(
                  value.optionalExtensionDependencies,
                  "optionalExtensionDependencies",
                  id,
              )
            : undefined;
    if (
        (extensionDependencies !== undefined ||
            optionalExtensionDependencies !== undefined) &&
        compareSemVer(
            parseSemVer(schemaVersion, "schemaVersion"),
            parseSemVer("1.4.0", "schemaVersion"),
        ) < 0
    ) {
        throw new TypeError(
            "Extension manifest extensionDependencies and optionalExtensionDependencies require schemaVersion 1.4.0 or newer.",
        );
    }
    if (
        extensionDependencies !== undefined &&
        optionalExtensionDependencies !== undefined
    ) {
        for (const dependencyId of Object.keys(extensionDependencies)) {
            if (Object.hasOwn(optionalExtensionDependencies, dependencyId)) {
                throw new TypeError(
                    `Extension dependency ${dependencyId} cannot be declared in both extensionDependencies and optionalExtensionDependencies.`,
                );
            }
        }
    }
    return {
        activation,
        apiVersion,
        capabilities: parsedCapabilities,
        ...(config === undefined ? {} : { config }),
        entry,
        ...(extensionDependencies === undefined
            ? {}
            : { extensionDependencies }),
        extensions: readExtensions(value.extensions),
        hostDependencies: readHostDependencies(value.hostDependencies),
        id,
        ...(idleTimeoutMs === undefined ? {} : { idleTimeoutMs }),
        name: readString(value.name, "name"),
        ...(optionalExtensionDependencies === undefined
            ? {}
            : { optionalExtensionDependencies }),
        schemaVersion,
        ...(secrets === undefined ? {} : { secrets }),
        version: readString(value.version, "version"),
    };
}

const SECRET_SLOT_KEY_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/u;
const SECRET_VISIBILITIES = new Set<SecretVisibility>([
    "model-hidden",
    "model-blind",
    "user-only",
]);

function readSecrets(value: unknown): ExtensionSecretsDeclaration {
    if (!isRecord(value))
        throw new TypeError("Extension manifest secrets must be an object.");
    assertOnlyKeys(value, ["slots"]);
    if (!Array.isArray(value.slots) || value.slots.length === 0) {
        throw new TypeError(
            "Extension manifest secrets.slots must be a non-empty array.",
        );
    }
    const seen = new Set<string>();
    const slots: ExtensionSecretSlotDeclaration[] = value.slots.map(
        (entry, index) => {
            if (!isRecord(entry)) {
                throw new TypeError(
                    `Extension manifest secrets.slots[${index}] must be an object.`,
                );
            }
            assertOnlyKeys(entry, ["key", "optional", "summary", "visibility"]);
            const key = readString(
                entry.key,
                `secrets.slots[${index}].key`,
            );
            if (!SECRET_SLOT_KEY_PATTERN.test(key)) {
                throw new TypeError(
                    `Extension manifest secrets.slots[${index}].key must match [A-Za-z0-9_.-]{1,64}.`,
                );
            }
            if (seen.has(key)) {
                throw new TypeError(
                    `Extension manifest secrets.slots contains duplicate key: ${key}.`,
                );
            }
            seen.add(key);
            const summary = readString(
                entry.summary,
                `secrets.slots[${index}].summary`,
            );
            let optional: boolean | undefined;
            if (entry.optional !== undefined) {
                if (typeof entry.optional !== "boolean") {
                    throw new TypeError(
                        `Extension manifest secrets.slots[${index}].optional must be a boolean.`,
                    );
                }
                optional = entry.optional;
            }
            let visibility: SecretVisibility | undefined;
            if (entry.visibility !== undefined) {
                if (
                    typeof entry.visibility !== "string" ||
                    !SECRET_VISIBILITIES.has(entry.visibility as SecretVisibility)
                ) {
                    throw new TypeError(
                        `Extension manifest secrets.slots[${index}].visibility must be model-hidden, model-blind, or user-only.`,
                    );
                }
                visibility = entry.visibility as SecretVisibility;
            }
            return {
                key,
                ...(optional === undefined ? {} : { optional }),
                summary,
                ...(visibility === undefined ? {} : { visibility }),
            };
        },
    );
    return { slots };
}

function readConfig(value: unknown): NonNullable<ExtensionManifest["config"]> {
    if (!isRecord(value))
        throw new TypeError("Extension manifest config must be an object.");
    assertOnlyKeys(value, ["coreAccess", "default", "schema"]);
    const hasDefault = Object.hasOwn(value, "default");
    const hasSchema = Object.hasOwn(value, "schema");
    if (hasDefault !== hasSchema) {
        throw new TypeError(
            "Extension manifest config.default and config.schema must be declared together.",
        );
    }
    const coreAccess = readCoreConfigAccess(value.coreAccess);
    if (!hasDefault && coreAccess === undefined) {
        throw new TypeError(
            "Extension manifest config must declare an owned schema or coreAccess scope.",
        );
    }
    if (!hasDefault) return { coreAccess: coreAccess! };

    const defaultValue = cloneJsonValue(value.default, "config.default");
    if (!isRecord(defaultValue)) {
        throw new TypeError(
            "Extension manifest config.default must be a JSON object.",
        );
    }
    const schema = cloneJsonValue(value.schema, "config.schema");
    if (typeof schema !== "boolean" && !isRecord(schema)) {
        throw new TypeError(
            "Extension manifest config.schema must be a JSON Schema object or boolean.",
        );
    }
    return {
        ...(coreAccess === undefined ? {} : { coreAccess }),
        default: defaultValue as Record<string, ExtensionJsonValue>,
        schema: schema as boolean | Record<string, ExtensionJsonValue>,
    };
}

function readCoreConfigAccess(
    value: unknown,
): Readonly<Record<string, ExtensionCoreConfigAccess>> | undefined {
    if (value === undefined) return undefined;
    if (!isRecord(value))
        throw new TypeError(
            "Extension manifest config.coreAccess must be an object.",
        );
    const access: Record<string, ExtensionCoreConfigAccess> = {};
    for (const [path, permission] of Object.entries(value)) {
        if (!isConfigPath(path)) {
            throw new TypeError(
                `Invalid Extension Core Config access path: ${path}.`,
            );
        }
        if (permission !== "read" && permission !== "read-write") {
            throw new TypeError(
                `Extension Core Config access for ${path} must be read or read-write.`,
            );
        }
        access[path] = permission;
    }
    if (Object.keys(access).length === 0)
        throw new TypeError(
            "Extension manifest config.coreAccess must not be empty.",
        );
    return access;
}

function isConfigPath(value: string): boolean {
    return /^[a-z][a-z0-9-]*(?:\.[A-Za-z][A-Za-z0-9_-]*)+$/u.test(value);
}

function readActivationPolicy(value: unknown): ExtensionManifest["activation"] {
    if (value === "lazy" || value === "eager") return value;
    throw new TypeError(
        "Extension manifest activation must be either lazy or eager.",
    );
}

function assertOnlyKeys(
    value: Record<string, unknown>,
    allowed: readonly string[],
): void {
    const allowedSet = new Set(allowed);
    const unknown = Object.keys(value).filter((key) => !allowedSet.has(key));
    if (unknown.length > 0)
        throw new TypeError(`Unknown Extension manifest field: ${unknown[0]}.`);
}

function readCompatibilityVersion(value: unknown, field: string): string {
    if (typeof value === "string") {
        parseSemVer(value, field);
        return value;
    }
    throw new TypeError(
        `Extension manifest ${field} must be an x.y.z version string.`,
    );
}

function assertCompatibleVersion(
    requested: string,
    current: string,
    field: string,
): void {
    const requestedVersion = parseSemVer(requested, field);
    const currentVersion = parseSemVer(current, field);
    if (
        requestedVersion.major !== currentVersion.major ||
        compareSemVer(requestedVersion, currentVersion) > 0
    ) {
        throw new TypeError(
            `Unsupported Extension ${field}: ${requested}. Host supports ${current}.`,
        );
    }
}

interface SemVer {
    major: number;
    minor: number;
    patch: number;
}

function parseSemVer(value: string, field: string): SemVer {
    const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u.exec(value);
    if (match === null) {
        throw new TypeError(
            `Extension manifest ${field} must be an x.y.z version string.`,
        );
    }
    const major = Number(match[1]);
    const minor = Number(match[2]);
    const patch = Number(match[3]);
    if (![major, minor, patch].every(Number.isSafeInteger)) {
        throw new TypeError(
            `Extension manifest ${field} contains an unsafe version component.`,
        );
    }
    return { major, minor, patch };
}

function compareSemVer(left: SemVer, right: SemVer): number {
    if (left.major !== right.major) return left.major - right.major;
    if (left.minor !== right.minor) return left.minor - right.minor;
    return left.patch - right.patch;
}

function readString(value: unknown, field: string): string {
    if (typeof value === "string" && value.length > 0 && value.trim() === value)
        return value;
    throw new TypeError(
        `Extension manifest ${field} must be a non-empty trimmed string.`,
    );
}

function readLocalId(value: unknown, field: string): string {
    const id = readString(value, field);
    if (/^[a-z][a-z0-9-]*$/u.test(id)) return id;
    throw new TypeError(
        `Extension manifest ${field} must match [a-z][a-z0-9-]*.`,
    );
}

function readExtensions(
    value: unknown,
): Readonly<Record<string, readonly ExtensionPointDeclaration[]>> {
    if (value === undefined) return {};
    if (!isRecord(value))
        throw new TypeError("Extension extensions must be an object.");
    const extensions: Record<string, readonly ExtensionPointDeclaration[]> = {};
    for (const [pointId, declarations] of Object.entries(value)) {
        if (!/^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+$/u.test(pointId)) {
            throw new TypeError(`Invalid Extension Point id: ${pointId}.`);
        }
        if (!Array.isArray(declarations)) {
            throw new TypeError(
                `Extension Point ${pointId} declarations must be an array.`,
            );
        }
        const parsed = declarations.map((declaration, index) =>
            readDeclaration(declaration, pointId, index),
        );
        const ids = parsed.map((declaration) => declaration.id);
        if (new Set(ids).size !== ids.length) {
            throw new TypeError(
                `Extension Point ${pointId} declarations must not contain duplicate ids.`,
            );
        }
        extensions[pointId] = parsed;
    }
    return extensions;
}

function readDeclaration(
    value: unknown,
    pointId: string,
    index: number,
): ExtensionPointDeclaration {
    if (!isRecord(value)) {
        throw new TypeError(
            `Extension Point ${pointId} declaration ${index} must be an object.`,
        );
    }
    const id = readString(value.id, `${pointId}[${index}].id`);
    const declaration: { id: string } & Record<string, ExtensionJsonValue> = {
        id,
    };
    for (const [key, candidate] of Object.entries(value)) {
        if (key === "id") continue;
        declaration[key] = cloneJsonValue(
            candidate,
            `${pointId}[${index}].${key}`,
        );
    }
    return declaration;
}

function cloneJsonValue(value: unknown, field: string): ExtensionJsonValue {
    if (
        value === null ||
        typeof value === "string" ||
        typeof value === "boolean"
    )
        return value;
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (Array.isArray(value))
        return value.map((candidate, index) =>
            cloneJsonValue(candidate, `${field}[${index}]`),
        );
    if (isRecord(value)) {
        const result: Record<string, ExtensionJsonValue> = {};
        for (const [key, candidate] of Object.entries(value))
            result[key] = cloneJsonValue(candidate, `${field}.${key}`);
        return result;
    }
    throw new TypeError(`Extension manifest ${field} must be JSON-compatible.`);
}

function readExtensionDependencies(
    value: unknown,
    field: "extensionDependencies" | "optionalExtensionDependencies",
    selfId: string,
): Readonly<Record<string, string>> {
    if (!isRecord(value) || Array.isArray(value)) {
        throw new TypeError(
            `Extension ${field} must map Extension ids to version ranges.`,
        );
    }
    const dependencies: Record<string, string> = {};
    for (const [candidate, range] of Object.entries(value)) {
        const dependencyId = readLocalId(candidate, `${field} key`);
        if (dependencyId === selfId) {
            throw new TypeError(
                `Extension ${selfId} cannot declare a self-dependency in ${field}.`,
            );
        }
        if (typeof range !== "string" || !isExtensionVersionRange(range)) {
            throw new TypeError(
                `Invalid Extension dependency version range for ${dependencyId} in ${field}: ${String(range)}.`,
            );
        }
        dependencies[dependencyId] = range;
    }
    return Object.freeze(dependencies);
}

function readHostDependencies(
    value: unknown,
): Readonly<Record<string, string>> {
    if (value === undefined) return {};
    if (!isRecord(value) || Array.isArray(value)) {
        throw new TypeError(
            "Extension hostDependencies must map package roots to version ranges.",
        );
    }
    const dependencies: Record<string, string> = {};
    for (const [candidate, range] of Object.entries(value)) {
        const dependency = readHostDependencyPackage(candidate);
        dependencies[dependency] = readHostDependencyRange(range, dependency);
    }
    return dependencies;
}

function readHostDependencyPackage(value: unknown): string {
    if (
        typeof value !== "string" ||
        value.trim() !== value ||
        !isPackageRoot(value)
    ) {
        throw new TypeError(
            `Invalid Extension host dependency: ${String(value)}.`,
        );
    }
    if (value.startsWith("@portable-devshell/")) {
        throw new TypeError(
            "Extension hostDependencies must not expose portable-devshell internal packages.",
        );
    }
    return value;
}

function readHostDependencyRange(value: unknown, dependency: string): string {
    if (typeof value !== "string" || !isExtensionVersionRange(value)) {
        throw new TypeError(
            `Invalid Extension host dependency version range for ${dependency}: ${String(value)}.`,
        );
    }
    return value;
}

export function satisfiesExtensionVersionRange(
    version: string,
    range: string,
): boolean {
    const current = parseSemVer(version, "host dependency version");
    if (range === "*") return true;
    const operator = range[0] === "^" || range[0] === "~" ? range[0] : "=";
    const requested = parseSemVer(
        operator === "=" ? range : range.slice(1),
        "host dependency version range",
    );
    if (compareSemVer(current, requested) < 0) return false;
    if (operator === "=") return compareSemVer(current, requested) === 0;
    if (operator === "~")
        return (
            current.major === requested.major &&
            current.minor === requested.minor
        );
    if (requested.major > 0) return current.major === requested.major;
    if (requested.minor > 0)
        return current.major === 0 && current.minor === requested.minor;
    return (
        current.major === 0 &&
        current.minor === 0 &&
        current.patch === requested.patch
    );
}

function isExtensionVersionRange(value: string): boolean {
    if (value === "*") return true;
    const candidate =
        value.startsWith("^") || value.startsWith("~") ? value.slice(1) : value;
    return /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u.test(candidate);
}

function isPackageRoot(value: string): boolean {
    return /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/u.test(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

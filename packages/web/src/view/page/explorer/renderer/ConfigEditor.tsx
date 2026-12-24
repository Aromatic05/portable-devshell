import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Errors, Input, runInstanceProcess, type JsonValue } from "@portable-devshell/shared";

import { useWebDomains } from "../../../../app/domain/Context.js";
import { useUnsavedChangesGuard } from "../../../../app/UnsavedChanges.js";
import type { ExplorerNodeContext } from "./Registry.js";
import { ChevronIcon, InlineConfirmButton, SummaryStrip } from "../shell/Primitives.js";

interface SchemaProp {
    readonly additionalProperties?: boolean | SchemaProp;
    readonly anyOf?: readonly SchemaProp[];
    readonly const?: JsonValue;
    readonly description?: string;
    readonly enum?: readonly JsonValue[];
    readonly items?: SchemaProp;
    readonly minLength?: number;
    readonly oneOf?: readonly SchemaProp[];
    readonly properties?: Readonly<Record<string, SchemaProp>>;
    readonly readOnly?: boolean;
    readonly type?: string | readonly string[];
}

interface ConfigSectionDef {
    readonly defaultOpen: boolean;
    readonly description: string;
    readonly id: string;
    readonly keys: readonly string[];
    readonly tier: "advanced" | "primary" | "secondary";
    readonly title: string;
}

const ACRONYMS = new Set([
    "api",
    "cpu",
    "cwd",
    "dns",
    "env",
    "http",
    "https",
    "id",
    "ip",
    "json",
    "mcp",
    "pid",
    "pty",
    "rpc",
    "ssh",
    "tcp",
    "tls",
    "tty",
    "ui",
    "url",
    "ws",
    "wsl",
]);

const LABEL_OVERRIDES: Readonly<Record<string, string>> = {
    approvalPolicy: "Approval Policy",
    cwd: "Working Directory",
    env: "Environment Variables",
    mcp: "MCP Integration",
    orbstack: "OrbStack",
    podman: "Podman",
    ssh: "SSH Connection",
    wsl: "WSL",
};

const FIELD_HINTS: Readonly<Record<string, string>> = {
    effectiveMode: "Computed from current mode and control policy.",
    remote: "Allowed remote host patterns (* allows any).",
};

const INSTANCE_META_KEYS = new Set(["createdAt", "id", "name", "provider", "version"]);
const FIELD_ALLOWED_PROVIDERS: Readonly<Record<string, readonly string[]>> = {
    container: ["docker", "podman"],
    dockerBinary: ["docker"],
    podmanBinary: ["podman"],
    reverseInviteReservation: ["reverse"],
    ssh: ["ssh"],
};

const WHOLE_OBJECT_PATCH_KEYS = new Set([
    "alerts",
    "approvalPolicy",
    "container",
    "env",
    "execution",
    "logs",
    "modelOutput",
    "oauth2",
    "ssh",
    "tools",
]);

const INSTANCE_SECTIONS: readonly ConfigSectionDef[] = [
    {
        defaultOpen: true,
        description: "Instance availability, description, and organizational tags.",
        id: "general",
        keys: ["enabled", "description", "tags"],
        tier: "primary",
        title: "General",
    },
    {
        defaultOpen: true,
        description: "Working directory, shell execution defaults, and environment variables.",
        id: "runtime",
        keys: [
            "workspace",
            "execution",
            "env",
            "ssh",
            "container",
            "dockerBinary",
            "podmanBinary",
            "reverseInviteReservation",
        ],
        tier: "primary",
        title: "Workspace & Runtime",
    },
    {
        defaultOpen: false,
        description: "Command restrictions, sandbox boundaries, and approval rules.",
        id: "security",
        keys: ["security", "approvalPolicy"],
        tier: "secondary",
        title: "Security & Approval",
    },
    {
        defaultOpen: false,
        description: "Enabled extensions, MCP servers, and scheduled tool integrations.",
        id: "integrations",
        keys: ["extensions", "mcp", "tools"],
        tier: "secondary",
        title: "Extensions & Tools",
    },
    {
        defaultOpen: false,
        description: "Log retention, alert thresholds, and low-level diagnostics.",
        id: "diagnostics",
        keys: ["logs", "alerts"],
        tier: "advanced",
        title: "Diagnostics & Alerts",
    },
];

const GENERIC_ADVANCED_KEYS = new Set([
    "advanced",
    "alerts",
    "audit",
    "debug",
    "diagnostics",
    "limits",
    "log",
    "logging",
    "logs",
    "metrics",
    "telemetry",
    "timeouts",
]);

function isComputedReadOnlyField(name: string, prop?: SchemaProp): boolean {
    return prop?.readOnly === true || name === "effectiveMode" || /^effective[A-Z]/u.test(name);
}

function humanizeKey(key: string): string {
    if (LABEL_OVERRIDES[key]) return LABEL_OVERRIDES[key];
    return key
        .replace(/([a-z0-9])([A-Z])/gu, "$1 $2")
        .replace(/[_-]+/gu, " ")
        .trim()
        .split(/\s+/u)
        .map((w) => {
            const lower = w.toLowerCase();
            return ACRONYMS.has(lower)
                ? lower.toUpperCase()
                : lower.charAt(0).toUpperCase() + lower.slice(1);
        })
        .join(" ");
}

function isNullableSchema(prop?: SchemaProp): boolean {
    if (!prop) return false;
    if (Array.isArray(prop.type) && prop.type.includes("null")) return true;
    const variants = prop.anyOf ?? prop.oneOf;
    return Array.isArray(variants) && variants.some((v) => v.type === "null");
}

function unwrapNullableSchema(prop?: SchemaProp): SchemaProp | undefined {
    if (!prop) return undefined;
    const variants = prop.anyOf ?? prop.oneOf;
    if (!Array.isArray(variants) || variants.length === 0) return prop;
    const nonNull = variants.filter((v) => v.type !== "null");
    if (nonNull.length === 1 && nonNull.length < variants.length) {
        return {
            ...nonNull[0],
            ...(prop.description && !nonNull[0]!.description
                ? { description: prop.description }
                : {}),
            ...(prop.readOnly ? { readOnly: true } : {}),
        };
    }
    return prop;
}

function hasMultiBranchUnion(prop?: SchemaProp): boolean {
    const unwrapped = unwrapNullableSchema(prop);
    return (
        (Array.isArray(unwrapped?.oneOf) && unwrapped.oneOf.length > 0) ||
        (Array.isArray(unwrapped?.anyOf) && unwrapped.anyOf.length > 0)
    );
}

function isStringType(prop?: SchemaProp): boolean {
    const unwrapped = unwrapNullableSchema(prop);
    if (!unwrapped || unwrapped.oneOf || unwrapped.anyOf || unwrapped.properties) return false;
    if (unwrapped.type === "string") return true;
    return (
        Array.isArray(unwrapped.type) &&
        unwrapped.type.includes("string") &&
        unwrapped.type.every((t) => t === "string" || t === "null")
    );
}

function primaryType(prop?: SchemaProp, sample?: JsonValue): string {
    const unwrapped = unwrapNullableSchema(prop);
    const t = unwrapped?.type;
    if (typeof t === "string") return t;
    if (Array.isArray(t)) {
        const nonNull = t.find((x) => x !== "null");
        if (nonNull) return nonNull;
    }
    if (typeof sample === "boolean") return "boolean";
    if (typeof sample === "number") return "number";
    if (typeof sample === "string") return "string";
    if (Array.isArray(sample)) return "array";
    if (Input.isRecord(sample)) return "object";
    return "string";
}

function isStringArrayField(prop?: SchemaProp, sample?: JsonValue): boolean {
    const unwrapped = unwrapNullableSchema(prop);
    if (unwrapped?.items) {
        return isStringType(unwrapped.items);
    }
    if (hasMultiBranchUnion(unwrapped)) return false;
    return (
        Array.isArray(sample) &&
        sample.length > 0 &&
        sample.every((item) => typeof item === "string")
    );
}

function isStringRecordField(name: string, prop?: SchemaProp): boolean {
    if (name === "env") return true;
    const unwrapped = unwrapNullableSchema(prop);
    if (!unwrapped || unwrapped.properties || hasMultiBranchUnion(unwrapped)) return false;
    return (
        unwrapped.additionalProperties !== undefined &&
        typeof unwrapped.additionalProperties === "object" &&
        isStringType(unwrapped.additionalProperties)
    );
}

function isStructuredMapField(name: string, prop?: SchemaProp): boolean {
    if (isStringRecordField(name, prop)) return false;
    const unwrapped = unwrapNullableSchema(prop);
    if (!unwrapped || unwrapped.properties || hasMultiBranchUnion(unwrapped)) return false;
    return (
        unwrapped.type === "object" &&
        unwrapped.additionalProperties !== undefined &&
        unwrapped.additionalProperties !== false
    );
}

function isComplexJsonField(name: string, prop?: SchemaProp, sample?: JsonValue): boolean {
    const unwrapped = unwrapNullableSchema(prop);
    if (hasMultiBranchUnion(unwrapped)) return true;
    if (isStructuredMapField(name, unwrapped)) return true;
    const kind = primaryType(unwrapped, sample);
    if (kind === "array" && !isStringArrayField(unwrapped, sample)) return true;
    return false;
}

function describeComplexSchemaHint(prop?: SchemaProp): string | undefined {
    const unwrapped = unwrapNullableSchema(prop);
    if (!unwrapped) return "JSON value";
    const variants = unwrapped.oneOf ?? unwrapped.anyOf;
    if (Array.isArray(variants) && variants.length > 0) {
        const labels = variants.map((v) => {
            if (v.const !== undefined) return JSON.stringify(v.const);
            const modeProp = v.properties?.mode;
            if (modeProp?.const !== undefined) return String(modeProp.const);
            if (v.type === "array") return "array";
            if (typeof v.type === "string") return v.type;
            return "object";
        });
        return `JSON (${labels.join(" | ")})`;
    }
    if (unwrapped.type === "array") return "JSON array of structured entries";
    if (unwrapped.type === "object" && unwrapped.additionalProperties) {
        return "JSON object map";
    }
    return "JSON value";
}

function extractSchemaProps(raw: JsonValue | undefined): Readonly<Record<string, SchemaProp>> {
    if (!Input.isRecord(raw)) return {};
    const inner = Input.isRecord(raw.schema) ? raw.schema : raw;
    return Input.isRecord(inner.properties)
        ? (inner.properties as unknown as Readonly<Record<string, SchemaProp>>)
        : {};
}

function computePatch(
    base: Readonly<Record<string, JsonValue>>,
    draft: Readonly<Record<string, JsonValue>>,
    configPath?: string,
    schemaProps?: Readonly<Record<string, SchemaProp>>,
    includeDeletedOptional = false,
): Record<string, JsonValue> {
    const patch: Record<string, JsonValue> = {};
    const keys = new Set([...Object.keys(base), ...Object.keys(draft)]);
    for (const k of keys) {
        const hasNext = Object.prototype.hasOwnProperty.call(draft, k);
        const prevVal = base[k];
        const prop = schemaProps?.[k];
        if (!hasNext) {
            if (
                prevVal !== undefined &&
                (includeDeletedOptional || prop === undefined || isNullableSchema(prop))
            ) {
                patch[k] = null;
            }
            continue;
        }
        const nextVal = draft[k]!;
        if (JSON.stringify(prevVal) === JSON.stringify(nextVal)) continue;
        if (Input.isRecord(prevVal) && Input.isRecord(nextVal)) {
            if (WHOLE_OBJECT_PATCH_KEYS.has(k)) {
                patch[k] = nextVal;
            } else {
                const subProps = unwrapNullableSchema(prop)?.properties;
                const sub = computePatch(
                    prevVal,
                    nextVal,
                    undefined,
                    subProps,
                    includeDeletedOptional,
                );
                if (Object.keys(sub).length > 0) patch[k] = sub;
            }
        } else {
            patch[k] = nextVal;
        }
    }
    if (configPath === "/config/web") {
        attachCoupledFlatAuth(patch, draft);
    } else if (
        configPath === "/config/mcp" &&
        Input.isRecord(patch.oauth2) &&
        patch.oauth2.approval === "tui"
    ) {
        const nextOAuth2 = { ...patch.oauth2 };
        delete nextOAuth2.token;
        patch.oauth2 = nextOAuth2;
    } else if (
        configPath &&
        /^\/config\/instances\/[^/]+$/u.test(configPath) &&
        Input.isRecord(patch.mcp) &&
        Input.isRecord(draft.mcp)
    ) {
        attachCoupledFlatAuth(patch.mcp, draft.mcp);
    }
    return patch;
}

function attachCoupledFlatAuth(
    targetPatch: Record<string, JsonValue>,
    sourceDraft: Readonly<Record<string, JsonValue>>,
): void {
    const touchedAuth = "auth" in targetPatch || "token" in targetPatch || "oauth2" in targetPatch;
    if (!touchedAuth || typeof sourceDraft.auth !== "string") return;
    targetPatch.auth = sourceDraft.auth;
    if (sourceDraft.auth === "token") {
        if (sourceDraft.token !== undefined) targetPatch.token = sourceDraft.token;
        delete targetPatch.oauth2;
    } else if (sourceDraft.auth === "oauth2") {
        if (sourceDraft.oauth2 !== undefined) targetPatch.oauth2 = sourceDraft.oauth2;
        delete targetPatch.token;
    } else {
        delete targetPatch.token;
        delete targetPatch.oauth2;
    }
}

function mergeExternalBase(
    prevBase: Readonly<Record<string, JsonValue>>,
    nextBase: Readonly<Record<string, JsonValue>>,
    currentDraft: Readonly<Record<string, JsonValue>>,
): Record<string, JsonValue> {
    const merged = cloneRecord(nextBase);
    const keys = new Set([
        ...Object.keys(prevBase),
        ...Object.keys(nextBase),
        ...Object.keys(currentDraft),
    ]);
    for (const k of keys) {
        const prevVal = prevBase[k];
        const hasDraft = Object.prototype.hasOwnProperty.call(currentDraft, k);
        const draftVal = currentDraft[k];
        if (JSON.stringify(prevVal) === JSON.stringify(draftVal) && hasDraft === k in prevBase) {
            continue;
        }
        if (!hasDraft) {
            delete merged[k];
            continue;
        }
        if (
            !WHOLE_OBJECT_PATCH_KEYS.has(k) &&
            Input.isRecord(prevVal) &&
            Input.isRecord(nextBase[k]) &&
            Input.isRecord(draftVal)
        ) {
            merged[k] = mergeExternalBase(prevVal, nextBase[k]!, draftVal);
        } else {
            merged[k] = JSON.parse(JSON.stringify(draftVal)) as JsonValue;
        }
    }
    return merged;
}

function countDiffKeys(patch: Readonly<Record<string, JsonValue>>): number {
    let count = 0;
    for (const val of Object.values(patch)) {
        if (Input.isRecord(val)) {
            const sub = countDiffKeys(val);
            count += sub > 0 ? sub : 1;
        } else {
            count += 1;
        }
    }
    return count;
}

function cloneRecord(value: JsonValue | undefined): Record<string, JsonValue> {
    return Input.isRecord(value)
        ? (JSON.parse(JSON.stringify(value)) as Record<string, JsonValue>)
        : {};
}

function getAtPath(
    obj: Readonly<Record<string, JsonValue>>,
    path: readonly string[],
): JsonValue | undefined {
    let cursor: JsonValue | undefined = obj;
    for (const seg of path) {
        if (!Input.isRecord(cursor)) return undefined;
        cursor = cursor[seg];
    }
    return cursor;
}

function isFieldVisibleForProvider(fieldName: string, provider?: string): boolean {
    if (!provider) return true;
    if (INSTANCE_META_KEYS.has(fieldName)) return false;
    const allowed = FIELD_ALLOWED_PROVIDERS[fieldName];
    return allowed === undefined || allowed.includes(provider);
}

function isNestedGroup(name: string, val: JsonValue | undefined, prop?: SchemaProp): boolean {
    const unwrapped = unwrapNullableSchema(prop);
    if (isStringRecordField(name, unwrapped) || isComplexJsonField(name, unwrapped, val)) {
        return false;
    }
    if (primaryType(unwrapped, val) !== "object") return false;
    if (Object.keys(unwrapped?.properties ?? {}).length > 0) return true;
    return unwrapped === undefined && Input.isRecord(val) && Object.keys(val).length > 0;
}

function countNestedFields(val: JsonValue | undefined, prop?: SchemaProp): number {
    const unwrapped = unwrapNullableSchema(prop);
    return new Set([
        ...(Input.isRecord(val) ? Object.keys(val) : []),
        ...(unwrapped?.properties ? Object.keys(unwrapped.properties) : []),
    ]).size;
}

export function ConfigEditorView({
    ctx,
    targetPath,
}: {
    ctx: ExplorerNodeContext;
    targetPath?: string;
}) {
    const domains = useWebDomains();
    const ctxRef = useRef(ctx);
    ctxRef.current = ctx;
    const configPath = targetPath ?? ctx.node.path;
    const embedded = targetPath !== undefined && targetPath !== ctx.node.path;
    const [embeddedSnapshot, setEmbeddedSnapshot] = useState<JsonValue | undefined>(undefined);
    const [embeddedError, setEmbeddedError] = useState<string | undefined>(undefined);
    const [schemaProps, setSchemaProps] = useState<Readonly<Record<string, SchemaProp>>>({});
    const effectiveSnapshot = embedded ? embeddedSnapshot : ctx.stateSnapshot;
    const effectiveStateError = embedded ? embeddedError : ctx.stateError;
    const [draft, setDraft] = useState<Record<string, JsonValue>>(() =>
        cloneRecord(effectiveSnapshot),
    );
    const [jsonErrors, setJsonErrors] = useState<Readonly<Record<string, string>>>({});
    const [saving, setSaving] = useState(false);
    const [restartingControl, setRestartingControl] = useState(false);
    const [restartingInstance, setRestartingInstance] = useState(false);
    const [saveError, setSaveError] = useState<string | undefined>(undefined);
    const [saveNotice, setSaveNotice] = useState<string | undefined>(undefined);
    const [restartRequired, setRestartRequired] = useState(false);
    const [instanceReloadRequired, setInstanceReloadRequired] = useState(false);
    const [extensionConfigDomains, setExtensionConfigDomains] = useState<readonly string[]>([]);
    const [sectionOpenOverrides, setSectionOpenOverrides] = useState<
        Readonly<Record<string, boolean>>
    >({});
    const syncedPathRef = useRef(configPath);
    const baseRef = useRef<Record<string, JsonValue>>(cloneRecord(effectiveSnapshot));
    const draftRef = useRef(draft);
    draftRef.current = draft;

    const hasMethod = (name: string) =>
        embedded || Boolean(ctx.detail?.methods.some((m) => m.name === name && m.allowed));
    const hasSchemaMethod = hasMethod("schema");
    const hasUpdateMethod = hasMethod("update");
    const hasValidateMethod = hasMethod("validate");
    const isInstanceConfig = /^\/config\/instances\/[^/]+$/u.test(configPath);
    const instanceConfigName = isInstanceConfig
        ? configPath.slice("/config/instances/".length)
        : undefined;
    const isExtensionConfig = /^\/config\/extensions\/[^/]+$/u.test(configPath);
    const provider =
        isInstanceConfig && typeof draft.provider === "string" ? draft.provider : undefined;

    useEffect(() => {
        if (embedded || configPath !== "/config/extensions") {
            setExtensionConfigDomains([]);
            return;
        }
        let active = true;
        void ctxRef.current
            .invoke("/config/extensions", "list", {})
            .then((res) => {
                if (!active || !Array.isArray(res)) return;
                const ids = res
                    .map((entry) =>
                        Input.isRecord(entry) && typeof entry.id === "string"
                            ? entry.id
                            : undefined,
                    )
                    .filter((id): id is string => id !== undefined);
                setExtensionConfigDomains(ids);
            })
            .catch(() => {
                if (active) setExtensionConfigDomains([]);
            });
        return () => {
            active = false;
        };
    }, [configPath, embedded]);

    const loadEmbeddedSnapshot = useCallback(async () => {
        if (!embedded) return;
        setEmbeddedError(undefined);
        try {
            setEmbeddedSnapshot(await ctxRef.current.invoke(configPath, "get", {}));
        } catch (err) {
            setEmbeddedError(Errors.message(err));
        }
    }, [configPath, embedded]);

    useEffect(() => {
        if (!embedded) return;
        setEmbeddedSnapshot(undefined);
        void loadEmbeddedSnapshot();
    }, [embedded, loadEmbeddedSnapshot]);

    useEffect(() => {
        const nextBase = cloneRecord(effectiveSnapshot);
        if (syncedPathRef.current !== configPath) {
            syncedPathRef.current = configPath;
            baseRef.current = nextBase;
            setDraft(nextBase);
            setJsonErrors({});
            setSaveError(undefined);
            setSaveNotice(undefined);
            setRestartRequired(false);
            setInstanceReloadRequired(false);
            setSectionOpenOverrides({});
            return;
        }
        const prevBase = baseRef.current;
        const merged = mergeExternalBase(prevBase, nextBase, draftRef.current);
        baseRef.current = nextBase;
        setDraft(merged);
    }, [configPath, effectiveSnapshot]);

    useEffect(() => {
        let active = true;
        setSchemaProps({});
        if (!hasSchemaMethod) return;
        void ctxRef.current
            .invoke(configPath, "schema", {})
            .then((res) => {
                if (active) setSchemaProps(extractSchemaProps(res));
            })
            .catch(() => undefined);
        return () => {
            active = false;
        };
    }, [configPath, hasSchemaMethod]);

    const base = useMemo(() => cloneRecord(effectiveSnapshot), [effectiveSnapshot]);
    const patch = useMemo(
        () => computePatch(base, draft, configPath, schemaProps, isExtensionConfig),
        [base, configPath, draft, isExtensionConfig, schemaProps],
    );
    const dirtyCount = useMemo(() => countDiffKeys(patch), [patch]);
    const hasJsonErrors = Object.keys(jsonErrors).length > 0;
    const effectiveRestartRequired =
        restartRequired ||
        ((configPath === "/config/network" ||
            configPath === "/config/mcp" ||
            configPath === "/config/web") &&
            Input.isRecord(effectiveSnapshot) &&
            effectiveSnapshot.restartControlRequired === true);
    useUnsavedChangesGuard(dirtyCount > 0, "Discard unsaved configuration changes?");

    const handleSave = useCallback(async () => {
        if (
            !hasUpdateMethod ||
            dirtyCount === 0 ||
            hasJsonErrors ||
            saving ||
            ctxRef.current.disabled
        )
            return;
        setSaving(true);
        setSaveError(undefined);
        setSaveNotice(undefined);
        setRestartRequired(false);
        setInstanceReloadRequired(false);
        const submittedDraft = cloneRecord(draftRef.current);
        try {
            const payload = isExtensionConfig ? submittedDraft : patch;
            const result = await ctxRef.current.invoke(configPath, "update", payload);
            baseRef.current = submittedDraft;
            const restartNeeded = Input.isRecord(result) && result.restartControlRequired === true;
            const reloadNeeded = Input.isRecord(result) && result.reloadRequired === true;
            setRestartRequired(restartNeeded);
            setInstanceReloadRequired(Boolean(isInstanceConfig && reloadNeeded));
            const suffix = restartNeeded
                ? " Restart Control to apply listener/network changes."
                : reloadNeeded
                  ? " Restart the instance to apply changes."
                  : "";
            setSaveNotice(
                `Saved ${dirtyCount} changed field${dirtyCount === 1 ? "" : "s"}.${suffix}`,
            );
            if (embedded) await loadEmbeddedSnapshot();
            void domains.config.refresh();
            await ctxRef.current.refresh();
        } catch (err) {
            setSaveError(Errors.message(err));
        } finally {
            setSaving(false);
        }
    }, [
        configPath,
        dirtyCount,
        domains.config,
        embedded,
        hasJsonErrors,
        hasUpdateMethod,
        isExtensionConfig,
        isInstanceConfig,
        loadEmbeddedSnapshot,
        patch,
        saving,
    ]);

    const handleRestartControl = useCallback(async () => {
        setRestartingControl(true);
        setSaveError(undefined);
        try {
            await ctxRef.current.invoke("/control/server", "restart", {});
            setRestartRequired(false);
            setSaveNotice("Control server restart requested.");
        } catch (err) {
            setSaveError(Errors.message(err));
        } finally {
            setRestartingControl(false);
        }
    }, []);

    const handleRestartInstance = useCallback(async () => {
        if (!instanceConfigName) return;
        setRestartingInstance(true);
        setSaveError(undefined);
        try {
            await runInstanceProcess(domains, instanceConfigName, "restart");
            setInstanceReloadRequired(false);
            setSaveNotice(`Instance "${instanceConfigName}" restarted.`);
            await domains.instances.refresh();
            await ctxRef.current.refresh();
        } catch (err) {
            setSaveError(Errors.message(err));
        } finally {
            setRestartingInstance(false);
        }
    }, [domains, instanceConfigName]);

    useEffect(() => {
        const onKeyDown = (e: KeyboardEvent) => {
            if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
                if (
                    !hasUpdateMethod ||
                    dirtyCount === 0 ||
                    hasJsonErrors ||
                    saving ||
                    ctx.disabled
                ) {
                    return;
                }
                e.preventDefault();
                void handleSave();
            }
        };
        window.addEventListener("keydown", onKeyDown);
        return () => window.removeEventListener("keydown", onKeyDown);
    }, [ctx.disabled, dirtyCount, handleSave, hasJsonErrors, hasUpdateMethod, saving]);

    const allTopKeys = useMemo(() => {
        const raw = Array.from(
            new Set([...Object.keys(draft), ...Object.keys(schemaProps)]),
        ).filter((k) => k !== "restartControlRequired");
        return isInstanceConfig ? raw.filter((k) => isFieldVisibleForProvider(k, provider)) : raw;
    }, [draft, isInstanceConfig, provider, schemaProps]);

    const categorizedSections = useMemo(() => {
        const available = new Set(allTopKeys);
        if (isInstanceConfig) {
            const assigned = new Set<string>();
            const sections: { readonly def: ConfigSectionDef; readonly keys: readonly string[] }[] =
                [];
            for (const def of INSTANCE_SECTIONS) {
                const matched = def.keys.filter((k) => available.has(k));
                for (const k of matched) assigned.add(k);
                if (matched.length > 0) sections.push({ def, keys: matched });
            }
            const leftovers = allTopKeys.filter((k) => !assigned.has(k)).sort();
            if (leftovers.length > 0) {
                const diagIdx = sections.findIndex((s) => s.def.id === "diagnostics");
                if (diagIdx >= 0) {
                    sections[diagIdx] = {
                        def: sections[diagIdx]!.def,
                        keys: [...sections[diagIdx]!.keys, ...leftovers],
                    };
                } else {
                    sections.push({
                        def: {
                            defaultOpen: false,
                            description: "Additional configuration options.",
                            id: "other",
                            keys: leftovers,
                            tier: "advanced",
                            title: "Advanced",
                        },
                        keys: leftovers,
                    });
                }
            }
            return sections;
        }

        const primaryKeys: string[] = [];
        const secondaryKeys: string[] = [];
        const advancedKeys: string[] = [];
        for (const k of [...allTopKeys].sort()) {
            if (GENERIC_ADVANCED_KEYS.has(k.toLowerCase())) advancedKeys.push(k);
            else if (isNestedGroup(k, draft[k], schemaProps[k])) secondaryKeys.push(k);
            else primaryKeys.push(k);
        }
        return [
            {
                def: {
                    defaultOpen: true,
                    description: "Core settings that control primary behavior.",
                    id: "primary",
                    keys: primaryKeys,
                    tier: "primary" as const,
                    title: "Core Settings",
                },
                keys: primaryKeys,
            },
            {
                def: {
                    defaultOpen: false,
                    description: "Feature-specific configuration sections.",
                    id: "features",
                    keys: secondaryKeys,
                    tier: "secondary" as const,
                    title: "Feature Sections",
                },
                keys: secondaryKeys,
            },
            {
                def: {
                    defaultOpen: false,
                    description: "Diagnostics, logging, and low-level tuning.",
                    id: "advanced",
                    keys: advancedKeys,
                    tier: "advanced" as const,
                    title: "Advanced & Diagnostics",
                },
                keys: advancedKeys,
            },
        ].filter((s) => s.keys.length > 0);
    }, [allTopKeys, draft, isInstanceConfig, schemaProps]);

    if (
        (!embedded && ctx.node.header?.status === "error") ||
        (Input.isRecord(effectiveSnapshot) && effectiveSnapshot.status === "error") ||
        (embedded && effectiveStateError !== undefined)
    ) {
        const msg =
            (Input.isRecord(effectiveSnapshot) && typeof effectiveSnapshot.error === "string"
                ? effectiveSnapshot.error
                : effectiveStateError) ?? "Configuration failed to load.";
        return (
            <div className="explorer-overview-stack">
                <div className="explorer-banner deny" role="alert">
                    <strong>Configuration Load Error</strong> — {msg}
                </div>
                <p className="explorer-empty-hint">
                    Fix the underlying config file or inspect the raw payload with{" "}
                    <code>{"{ } Raw"}</code>.
                </p>
            </div>
        );
    }

    if (effectiveSnapshot === undefined && Object.keys(draft).length === 0) {
        if (!embedded && ctx.node.header?.kind === "collection") {
            const childByPath = new Map<string, string>();
            for (const child of ctx.node.children) {
                if (!child.path.endsWith("/events")) {
                    childByPath.set(child.path, child.name);
                }
            }
            if (configPath === "/config/extensions") {
                for (const id of extensionConfigDomains) {
                    const p = `/config/extensions/${id}`;
                    if (!childByPath.has(p)) childByPath.set(p, id);
                }
            }
            const entries = Array.from(childByPath.entries()).sort((a, b) =>
                a[1].localeCompare(b[1]),
            );
            return (
                <div className="explorer-overview-stack">
                    {entries.length > 0 ? (
                        <div className="explorer-cap-pills">
                            {entries.map(([path, label]) => (
                                <button
                                    className="explorer-cap-pill"
                                    key={path}
                                    onClick={() => ctx.navigate(path)}
                                    type="button"
                                >
                                    <span>{label}</span>
                                    <span className="explorer-muted">→</span>
                                </button>
                            ))}
                        </div>
                    ) : (
                        <div className="explorer-banner warn explorer-banner-row">
                            <span>
                                No individual configuration entries are stored under{" "}
                                <code>{configPath}</code> yet.
                            </span>
                            {configPath === "/config/extensions" ? (
                                <button
                                    className="explorer-tonal-btn sm"
                                    onClick={() => ctx.navigate("/extensions")}
                                    type="button"
                                >
                                    Manage Extensions →
                                </button>
                            ) : null}
                        </div>
                    )}
                </div>
            );
        }
        return <p className="explorer-empty-hint">Loading configuration…</p>;
    }

    const setAtPath = (path: readonly string[], value: JsonValue) => {
        setDraft((prev) => {
            const next = cloneRecord(prev);
            let cursor: Record<string, JsonValue> = next;
            for (let i = 0; i < path.length - 1; i++) {
                const seg = path[i]!;
                if (!Input.isRecord(cursor[seg])) cursor[seg] = {};
                cursor = cursor[seg] as Record<string, JsonValue>;
            }
            cursor[path[path.length - 1]!] = value;
            return next;
        });
        setSaveNotice(undefined);
    };

    const deleteAtPath = (path: readonly string[]) => {
        setDraft((prev) => {
            const next = cloneRecord(prev);
            let cursor: Record<string, JsonValue> = next;
            for (let i = 0; i < path.length - 1; i++) {
                const seg = path[i]!;
                if (!Input.isRecord(cursor[seg])) return prev;
                cursor = cursor[seg] as Record<string, JsonValue>;
            }
            delete cursor[path[path.length - 1]!];
            return next;
        });
        setSaveNotice(undefined);
    };

    const setFieldJsonError = (fieldKey: string, err?: string) => {
        setJsonErrors((prev) => {
            if (!err && !(fieldKey in prev)) return prev;
            const next = { ...prev };
            if (err) next[fieldKey] = err;
            else delete next[fieldKey];
            return next;
        });
    };

    const handleReset = () => {
        setDraft(cloneRecord(effectiveSnapshot));
        setJsonErrors({});
        setSaveError(undefined);
        setSaveNotice(undefined);
    };

    const handleValidate = async () => {
        if (hasJsonErrors) return;
        setSaving(true);
        setSaveError(undefined);
        setSaveNotice(undefined);
        try {
            const payload = isExtensionConfig ? draft : dirtyCount > 0 ? patch : draft;
            await ctx.invoke(configPath, "validate", payload);
            setSaveNotice("Configuration is valid.");
        } catch (err) {
            setSaveError(Errors.message(err));
        } finally {
            setSaving(false);
        }
    };

    const readOnly = !hasUpdateMethod || saving || Boolean(ctx.disabled);

    const renderScalarControl = (
        name: string,
        fieldPath: readonly string[],
        val: JsonValue | undefined,
        prop: SchemaProp | undefined,
    ) => {
        const fieldKey = fieldPath.join(".");
        const unwrappedProp = unwrapNullableSchema(prop);
        const kind = primaryType(unwrappedProp, val);
        const enumVals = unwrappedProp?.enum;
        const label = humanizeKey(name);
        const isDirty = JSON.stringify(getAtPath(base, fieldPath)) !== JSON.stringify(val);
        const dirtyClass = isDirty ? " is-dirty" : "";
        const complexJson = isComplexJsonField(name, unwrappedProp, val);
        const hint =
            unwrappedProp?.description ??
            FIELD_HINTS[name] ??
            (complexJson ? describeComplexSchemaHint(unwrappedProp) : undefined);
        const labelEl = (
            <span className="explorer-config-label">
                <span className="explorer-config-label-title">{label}</span>
                {hint ? <span className="explorer-muted">{hint}</span> : null}
            </span>
        );

        if (isComputedReadOnlyField(name, unwrappedProp)) {
            return (
                <div className="explorer-config-field" key={fieldKey}>
                    {labelEl}
                    <div className="explorer-config-readonly-value">
                        <span className="explorer-mono">
                            {val === undefined || val === null ? "—" : String(val)}
                        </span>
                        <span className="explorer-tag neutral">Computed</span>
                    </div>
                </div>
            );
        }

        if (complexJson) {
            return (
                <div className={`explorer-config-field wide${dirtyClass}`} key={fieldKey}>
                    {labelEl}
                    <JsonFieldInput
                        ariaLabel={`${label} JSON`}
                        disabled={readOnly}
                        error={jsonErrors[fieldKey]}
                        onChange={(parsed) => {
                            setFieldJsonError(fieldKey, undefined);
                            setAtPath(fieldPath, parsed);
                        }}
                        onError={(err) => setFieldJsonError(fieldKey, err)}
                        value={val}
                    />
                </div>
            );
        }

        if (kind === "boolean") {
            return (
                <div className={`explorer-config-field${dirtyClass}`} key={fieldKey}>
                    {labelEl}
                    <label className="explorer-config-switch-row check-field">
                        <input
                            checked={Boolean(val)}
                            disabled={readOnly}
                            onChange={(e) => setAtPath(fieldPath, e.target.checked)}
                            type="checkbox"
                        />
                        <span>{val ? "Enabled" : "Disabled"}</span>
                    </label>
                </div>
            );
        }

        if (kind === "array" && isStringArrayField(unwrappedProp, val)) {
            const items = Array.isArray(val) ? val.map(String) : [];
            return (
                <div
                    className={`explorer-config-field${items.length > 0 || name === "remote" ? " wide" : ""}${dirtyClass}`}
                    key={fieldKey}
                >
                    {labelEl}
                    <StringListFieldInput
                        disabled={readOnly}
                        onChange={(nextItems) => setAtPath(fieldPath, [...nextItems])}
                        placeholder={
                            name === "env"
                                ? "Add KEY=VALUE and press Enter"
                                : `Add ${label.toLowerCase()} item and press Enter`
                        }
                        values={items}
                    />
                </div>
            );
        }

        if (isStringRecordField(name, unwrappedProp)) {
            const record: Record<string, string> = {};
            if (Input.isRecord(val)) {
                for (const [rk, rv] of Object.entries(val)) {
                    if (rv !== undefined && rv !== null) record[rk] = String(rv);
                }
            }
            return (
                <div className={`explorer-config-field wide${dirtyClass}`} key={fieldKey}>
                    {labelEl}
                    <KeyValueFieldInput
                        disabled={readOnly}
                        onChange={(next) => setAtPath(fieldPath, next)}
                        values={record}
                    />
                </div>
            );
        }

        const nullable = isNullableSchema(prop);

        return (
            <label
                className={`explorer-config-field${kind === "array" || kind === "object" ? " wide" : ""}${dirtyClass}`}
                key={fieldKey}
            >
                {labelEl}
                {enumVals && enumVals.length > 0 ? (
                    <select
                        className="explorer-compact-input"
                        disabled={readOnly}
                        onChange={(e) => {
                            if (e.target.value === "") {
                                if (nullable) setAtPath(fieldPath, null);
                                else deleteAtPath(fieldPath);
                            } else {
                                setAtPath(fieldPath, e.target.value);
                            }
                        }}
                        value={val === undefined || val === null ? "" : String(val)}
                    >
                        {nullable || val === undefined || val === null ? (
                            <option value="">— Unset —</option>
                        ) : null}
                        {enumVals.map((opt) => (
                            <option key={String(opt)} value={String(opt)}>
                                {String(opt)}
                            </option>
                        ))}
                    </select>
                ) : kind === "number" || kind === "integer" ? (
                    <input
                        className="explorer-compact-input"
                        disabled={readOnly}
                        onChange={(e) => {
                            const n = Number(e.target.value);
                            if (e.target.value === "") {
                                if (nullable) setAtPath(fieldPath, null);
                                else deleteAtPath(fieldPath);
                            } else if (Number.isFinite(n)) {
                                setAtPath(fieldPath, n);
                            }
                        }}
                        type="number"
                        value={typeof val === "number" ? String(val) : ""}
                    />
                ) : kind === "array" || kind === "object" ? (
                    <JsonFieldInput
                        ariaLabel={`${label} JSON`}
                        disabled={readOnly}
                        error={jsonErrors[fieldKey]}
                        onChange={(parsed) => {
                            setFieldJsonError(fieldKey, undefined);
                            setAtPath(fieldPath, parsed);
                        }}
                        onError={(err) => setFieldJsonError(fieldKey, err)}
                        value={val}
                    />
                ) : (
                    <input
                        className="explorer-compact-input"
                        disabled={readOnly}
                        onChange={(e) => {
                            if (e.target.value === "") {
                                if (nullable) setAtPath(fieldPath, null);
                                else if (
                                    unwrappedProp?.minLength !== undefined &&
                                    unwrappedProp.minLength > 0
                                ) {
                                    deleteAtPath(fieldPath);
                                } else {
                                    setAtPath(fieldPath, "");
                                }
                            } else {
                                setAtPath(fieldPath, e.target.value);
                            }
                        }}
                        placeholder={
                            name === "description" ? "Short human-readable note…" : undefined
                        }
                        type="text"
                        value={val === undefined || val === null ? "" : String(val)}
                    />
                )}
            </label>
        );
    };

    const renderFieldTree = (
        obj: Readonly<Record<string, JsonValue>>,
        props: Readonly<Record<string, SchemaProp>>,
        keys: readonly string[],
        prefix: readonly string[],
        depth: number,
    ) => {
        const scalars: string[] = [];
        const groups: string[] = [];
        for (const name of keys) {
            if (isNestedGroup(name, obj[name], props[name])) groups.push(name);
            else scalars.push(name);
        }
        return (
            <>
                {scalars.length > 0 ? (
                    <div className="explorer-config-grid">
                        {scalars.map((name) =>
                            renderScalarControl(name, [...prefix, name], obj[name], props[name]),
                        )}
                    </div>
                ) : null}
                {groups.map((name) => {
                    const subObj = Input.isRecord(obj[name]) ? obj[name] : {};
                    const unwrappedGroup = unwrapNullableSchema(props[name]);
                    const subProps = unwrappedGroup?.properties ?? {};
                    const subPath = [...prefix, name];
                    const subKeys = Array.from(
                        new Set([...Object.keys(subObj), ...Object.keys(subProps)]),
                    ).sort();
                    const fieldCount = countNestedFields(subObj, props[name]);
                    if (depth > 0) {
                        return (
                            <div className="explorer-config-nested-section" key={subPath.join(".")}>
                                <div className="explorer-config-subhead">
                                    <span className="explorer-config-subhead-title">
                                        {humanizeKey(name)}
                                    </span>
                                    <span className="explorer-muted">
                                        {fieldCount} setting{fieldCount === 1 ? "" : "s"}
                                    </span>
                                </div>
                                {renderFieldTree(subObj, subProps, subKeys, subPath, depth + 1)}
                            </div>
                        );
                    }
                    return (
                        <details className="explorer-config-group" key={subPath.join(".")}>
                            <summary className="explorer-config-group-title">
                                <span className="explorer-config-summary-left">
                                    <ChevronIcon />
                                    <span>{humanizeKey(name)}</span>
                                </span>
                                <span className="explorer-config-group-meta">
                                    {fieldCount} setting{fieldCount === 1 ? "" : "s"}
                                </span>
                            </summary>
                            <div className="explorer-config-group-body">
                                {renderFieldTree(subObj, subProps, subKeys, subPath, depth + 1)}
                            </div>
                        </details>
                    );
                })}
            </>
        );
    };

    return (
        <div className="explorer-overview-stack">
            {isInstanceConfig && !embedded ? (
                <SummaryStrip
                    items={[
                        {
                            label: "Instance",
                            mono: true,
                            value: typeof draft.name === "string" ? draft.name : ctx.node.name,
                        },
                        { label: "Provider", value: provider ?? "local" },
                        {
                            label: "Config State",
                            value: (
                                <span
                                    className={`explorer-tag ${draft.enabled === false ? "warn" : "allow"}`}
                                >
                                    {draft.enabled === false ? "disabled" : "enabled"}
                                </span>
                            ),
                        },
                        ...(typeof draft.createdAt === "string"
                            ? [{ label: "Created", value: draft.createdAt }]
                            : []),
                    ]}
                />
            ) : null}
            <div className={`explorer-config-bar sticky${dirtyCount > 0 ? " is-dirty" : ""}`}>
                <span className="explorer-muted">
                    {dirtyCount > 0
                        ? `${dirtyCount} unsaved change${dirtyCount === 1 ? "" : "s"} · Ctrl+S to save`
                        : "All fields synced with current configuration"}
                </span>
                {hasUpdateMethod || hasValidateMethod ? (
                    <div className="explorer-method-actions">
                        {hasValidateMethod ? (
                            <button
                                className="explorer-tonal-btn"
                                disabled={saving || hasJsonErrors || Boolean(ctx.disabled)}
                                onClick={() => void handleValidate()}
                                type="button"
                            >
                                Validate
                            </button>
                        ) : null}
                        {dirtyCount > 0 ? (
                            <button
                                className="explorer-tonal-btn"
                                disabled={saving}
                                onClick={handleReset}
                                type="button"
                            >
                                Reset
                            </button>
                        ) : null}
                        {hasUpdateMethod ? (
                            <button
                                className="explorer-exec-btn"
                                disabled={
                                    saving ||
                                    dirtyCount === 0 ||
                                    hasJsonErrors ||
                                    Boolean(ctx.disabled)
                                }
                                onClick={() => void handleSave()}
                                type="button"
                            >
                                {saving ? "Saving…" : "Save Changes"}
                            </button>
                        ) : null}
                    </div>
                ) : null}
            </div>
            {saveError ? (
                <div className="explorer-banner deny" role="alert">
                    {saveError}
                </div>
            ) : null}
            {saveNotice ? (
                <div className="explorer-banner allow" role="status">
                    {saveNotice}
                </div>
            ) : null}
            {effectiveRestartRequired ? (
                <div className="explorer-banner warn explorer-banner-row" role="status">
                    <span>
                        Control server restart is required for these configuration changes to take
                        effect.
                    </span>
                    <InlineConfirmButton
                        busyLabel="Restarting…"
                        confirmLabel="Confirm Restart"
                        disabled={restartingControl || Boolean(ctx.disabled)}
                        isBusy={restartingControl}
                        label="Restart Control"
                        onConfirm={() => void handleRestartControl()}
                    />
                </div>
            ) : null}
            {instanceReloadRequired && instanceConfigName ? (
                <div className="explorer-banner warn explorer-banner-row" role="status">
                    <span>
                        Restart instance <code>{instanceConfigName}</code> to apply these
                        configuration changes.
                    </span>
                    <InlineConfirmButton
                        busyLabel="Restarting…"
                        confirmLabel="Confirm Restart"
                        disabled={restartingInstance || Boolean(ctx.disabled)}
                        isBusy={restartingInstance}
                        label="Restart Instance"
                        onConfirm={() => void handleRestartInstance()}
                    />
                </div>
            ) : null}
            {categorizedSections.length > 1 ? (
                <div aria-label="Config sections" className="explorer-config-jump-bar">
                    {categorizedSections.map(({ def }) => (
                        <button
                            className="explorer-tonal-btn sm"
                            key={def.id}
                            onClick={() => {
                                if (def.tier !== "primary") {
                                    setSectionOpenOverrides((prev) => ({
                                        ...prev,
                                        [def.id]: true,
                                    }));
                                }
                                document
                                    .getElementById(`cfg-sec-${def.id}`)
                                    ?.scrollIntoView?.({ behavior: "smooth", block: "start" });
                            }}
                            type="button"
                        >
                            {def.title}
                        </button>
                    ))}
                </div>
            ) : null}
            <div className="explorer-config-form">
                {categorizedSections.map(({ def, keys }) => {
                    const body = (
                        <div className="explorer-config-card">
                            {renderFieldTree(draft, schemaProps, keys, [], 0)}
                        </div>
                    );
                    if (def.tier === "primary") {
                        return (
                            <section
                                className="explorer-config-tier primary"
                                id={`cfg-sec-${def.id}`}
                                key={def.id}
                            >
                                <div className="explorer-config-tier-head">
                                    <div>
                                        <h3 className="explorer-config-tier-title">{def.title}</h3>
                                        <p className="explorer-config-tier-desc">
                                            {def.description}
                                        </p>
                                    </div>
                                    <span className="explorer-tag accent">Core</span>
                                </div>
                                {body}
                            </section>
                        );
                    }
                    const isOpen = sectionOpenOverrides[def.id] ?? def.defaultOpen;
                    return (
                        <details
                            className={`explorer-config-tier ${def.tier}`}
                            id={`cfg-sec-${def.id}`}
                            key={def.id}
                            onToggle={(e) => {
                                const open = (e.currentTarget as HTMLDetailsElement).open;
                                setSectionOpenOverrides((prev) =>
                                    prev[def.id] === open ? prev : { ...prev, [def.id]: open },
                                );
                            }}
                            open={isOpen}
                        >
                            <summary className="explorer-config-tier-summary">
                                <span className="explorer-config-summary-left">
                                    <ChevronIcon />
                                    <span className="explorer-config-tier-summary-text">
                                        <span className="explorer-config-tier-title">
                                            {def.title}
                                        </span>
                                        <span className="explorer-config-tier-desc">
                                            {def.description}
                                        </span>
                                    </span>
                                </span>
                                <span className="explorer-config-summary-right">
                                    <span className="explorer-tag neutral">
                                        {keys.length} {keys.length === 1 ? "group" : "groups"}
                                    </span>
                                </span>
                            </summary>
                            {body}
                        </details>
                    );
                })}
            </div>
        </div>
    );
}

function StringListFieldInput({
    disabled,
    onChange,
    placeholder,
    values,
}: {
    disabled: boolean;
    onChange(next: readonly string[]): void;
    placeholder: string;
    values: readonly string[];
}) {
    const [draftItem, setDraftItem] = useState("");
    const commitItem = () => {
        const parts = draftItem
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean);
        if (parts.length === 0) return;
        const next = [...values];
        for (const p of parts) if (!next.includes(p)) next.push(p);
        onChange(next);
        setDraftItem("");
    };
    return (
        <div className="explorer-chip-editor">
            {values.length > 0 ? (
                <div className="explorer-chip-list">
                    {values.map((item) => (
                        <span className="explorer-chip" key={item}>
                            <span className="explorer-mono">{item}</span>
                            {!disabled ? (
                                <button
                                    aria-label={`Remove ${item}`}
                                    className="explorer-chip-remove"
                                    onClick={() => onChange(values.filter((v) => v !== item))}
                                    type="button"
                                >
                                    ×
                                </button>
                            ) : null}
                        </span>
                    ))}
                </div>
            ) : null}
            <div className="explorer-chip-add">
                <input
                    className="explorer-compact-input"
                    disabled={disabled}
                    onChange={(e) => setDraftItem(e.target.value)}
                    onKeyDown={(e) => {
                        if (e.key === "Enter") {
                            e.preventDefault();
                            commitItem();
                        }
                    }}
                    placeholder={placeholder}
                    type="text"
                    value={draftItem}
                />
                <button
                    className="explorer-tonal-btn"
                    disabled={disabled || !draftItem.trim()}
                    onClick={commitItem}
                    type="button"
                >
                    + Add
                </button>
            </div>
        </div>
    );
}

function KeyValueFieldInput({
    disabled,
    onChange,
    values,
}: {
    disabled: boolean;
    onChange(next: Record<string, string>): void;
    values: Readonly<Record<string, string>>;
}) {
    const [newKey, setNewKey] = useState("");
    const [newVal, setNewVal] = useState("");
    const entries = Object.entries(values);
    const addPair = () => {
        const k = newKey.trim();
        if (!k) return;
        onChange({ ...values, [k]: newVal });
        setNewKey("");
        setNewVal("");
    };
    const onEnter = (e: React.KeyboardEvent) => {
        if (e.key === "Enter") {
            e.preventDefault();
            addPair();
        }
    };
    return (
        <div className="explorer-kv-editor">
            {entries.length > 0 ? (
                <div className="explorer-kv-rows">
                    {entries.map(([k, v]) => (
                        <div className="explorer-kv-row" key={k}>
                            <code className="explorer-kv-key explorer-mono" title={k}>
                                {k}
                            </code>
                            <input
                                aria-label={`Value for ${k}`}
                                className="explorer-compact-input explorer-kv-val"
                                disabled={disabled}
                                onChange={(e) => onChange({ ...values, [k]: e.target.value })}
                                type="text"
                                value={v}
                            />
                            {!disabled ? (
                                <button
                                    aria-label={`Remove ${k}`}
                                    className="explorer-tonal-btn sm danger"
                                    onClick={() => {
                                        const next = { ...values };
                                        delete next[k];
                                        onChange(next);
                                    }}
                                    type="button"
                                >
                                    Remove
                                </button>
                            ) : null}
                        </div>
                    ))}
                </div>
            ) : null}
            <div className="explorer-chip-add">
                <input
                    className="explorer-compact-input"
                    disabled={disabled}
                    onChange={(e) => setNewKey(e.target.value)}
                    onKeyDown={onEnter}
                    placeholder="KEY"
                    type="text"
                    value={newKey}
                />
                <input
                    className="explorer-compact-input"
                    disabled={disabled}
                    onChange={(e) => setNewVal(e.target.value)}
                    onKeyDown={onEnter}
                    placeholder="value"
                    type="text"
                    value={newVal}
                />
                <button
                    className="explorer-tonal-btn"
                    disabled={disabled || !newKey.trim()}
                    onClick={addPair}
                    type="button"
                >
                    + Add
                </button>
            </div>
        </div>
    );
}

function JsonFieldInput({
    ariaLabel,
    disabled,
    error,
    onChange,
    onError,
    value,
}: {
    ariaLabel?: string;
    disabled: boolean;
    error?: string;
    onChange(val: JsonValue): void;
    onError(err?: string): void;
    value: JsonValue | undefined;
}) {
    const serialized = JSON.stringify(value ?? null, null, 2);
    const [text, setText] = useState(serialized);
    const focusedRef = useRef(false);
    const lastEmittedRef = useRef(serialized);

    useEffect(() => {
        if (serialized === lastEmittedRef.current) return;
        lastEmittedRef.current = serialized;
        if (!focusedRef.current) setText(serialized);
    }, [serialized]);

    return (
        <div className="explorer-json-field">
            <textarea
                aria-label={ariaLabel}
                className="explorer-try-textarea"
                disabled={disabled}
                onBlur={() => {
                    focusedRef.current = false;
                    if (!error && text !== serialized) {
                        setText(serialized);
                    }
                }}
                onChange={(e) => {
                    const next = e.target.value;
                    setText(next);
                    try {
                        const parsed = JSON.parse(next) as JsonValue;
                        lastEmittedRef.current = JSON.stringify(parsed ?? null, null, 2);
                        onChange(parsed);
                    } catch (err) {
                        onError(Errors.message(err));
                    }
                }}
                onFocus={() => {
                    focusedRef.current = true;
                }}
                rows={Math.min(8, Math.max(3, text.split("\n").length))}
                spellCheck={false}
                value={text}
            />
            {error ? <span className="explorer-field-err">{error}</span> : null}
        </div>
    );
}

const DEFAULT_CONFIG_SECTIONS = [
    {
        description: "Core control defaults and log level.",
        path: "/config/control",
        title: "Control",
    },
    {
        description: "MCP HTTP listener, OAuth approval mode, and output budget.",
        path: "/config/mcp",
        title: "MCP",
    },
    {
        description: "Web UI listener, public URL, and authentication.",
        path: "/config/web",
        title: "Web",
    },
    {
        description: "Unified/legacy listeners, direct transport, and ICE settings.",
        path: "/config/network",
        title: "Network",
    },
    {
        description: "Per-instance runtime, security, and provider settings.",
        path: "/config/instances",
        title: "Instances",
    },
    {
        description: "Extension configuration domains.",
        path: "/config/extensions",
        title: "Extensions",
    },
] as const;

export function ConfigRootView({ ctx }: { ctx: ExplorerNodeContext }) {
    const domains = useWebDomains();
    const [reloading, setReloading] = useState(false);
    const [notice, setNotice] = useState<string | undefined>(undefined);
    const [error, setError] = useState<string | undefined>(undefined);
    const canReload = Boolean(ctx.detail?.methods.some((m) => m.name === "reload" && m.allowed));

    const handleReload = async () => {
        setReloading(true);
        setError(undefined);
        setNotice(undefined);
        try {
            await ctx.invoke("/config", "reload", {});
            setNotice("Reloaded configuration from disk.");
            void domains.config.refresh();
            await ctx.refresh();
        } catch (err) {
            setError(Errors.message(err));
        } finally {
            setReloading(false);
        }
    };

    const childPaths = new Set(ctx.node.children.map((c) => c.path));
    const extraChildren = ctx.node.children.filter(
        (c) =>
            !c.path.endsWith("/events") &&
            !DEFAULT_CONFIG_SECTIONS.some((sec) => sec.path === c.path),
    );

    return (
        <div className="explorer-overview-stack">
            <div className="explorer-action-bar">
                {canReload ? (
                    <button
                        className="explorer-btn primary"
                        disabled={reloading || Boolean(ctx.disabled)}
                        onClick={() => void handleReload()}
                        type="button"
                    >
                        {reloading ? "Reloading…" : "Reload from disk"}
                    </button>
                ) : null}
            </div>
            {error ? (
                <div className="explorer-banner deny" role="alert">
                    {error}
                </div>
            ) : null}
            {notice ? (
                <div className="explorer-banner allow" role="status">
                    {notice}
                </div>
            ) : null}
            <section className="explorer-flat-section">
                <h3 className="explorer-section-heading">Configuration Sections</h3>
                <div className="explorer-cap-pills">
                    {DEFAULT_CONFIG_SECTIONS.map((sec) => (
                        <button
                            className="explorer-cap-pill"
                            key={sec.path}
                            onClick={() => ctx.navigate(sec.path)}
                            title={sec.description}
                            type="button"
                        >
                            <span>{sec.title}</span>
                            {childPaths.has(sec.path) ? null : (
                                <span className="explorer-muted">·</span>
                            )}
                            <span className="explorer-muted">→</span>
                        </button>
                    ))}
                    {extraChildren.map((child) => (
                        <button
                            className="explorer-cap-pill"
                            key={child.path}
                            onClick={() => ctx.navigate(child.path)}
                            type="button"
                        >
                            <span>{child.name}</span>
                            <span className="explorer-muted">→</span>
                        </button>
                    ))}
                </div>
            </section>
        </div>
    );
}

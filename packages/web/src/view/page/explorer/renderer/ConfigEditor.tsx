import { useEffect, useMemo, useRef, useState } from "react";
import {
    Errors,
    Input,
    MASKED_CONFIG_TOKEN,
    runInstanceProcess,
    type JsonValue,
} from "@portable-devshell/shared";

import { useWebDomains } from "../../../../app/domain/Context.js";
import { useUnsavedChangesGuard } from "../../../../app/UnsavedChanges.js";
import type { ExplorerNodeContext } from "./Registry.js";
import * as P from "../shell/Primitives.js";
import { ActionBtn, Muted, Tag } from "../shell/Primitives.js";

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

const ACRONYMS = new Set(
    "api cpu cwd dns env http https id ip json mcp pid pty rpc ssh tcp tls tty ui url ws wsl".split(
        " ",
    ),
);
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
const WHOLE_OBJECT_PATCH_KEYS = new Set(
    "alerts approvalPolicy container env execution logs modelOutput oauth2 ssh tools".split(" "),
);
const GENERIC_ADVANCED_KEYS = new Set(
    "advanced alerts audit debug diagnostics limits log logging logs metrics telemetry timeouts".split(
        " ",
    ),
);

const toSection = (
    id: string,
    title: string,
    tier: ConfigSectionDef["tier"],
    description: string,
    keys: readonly string[] | string,
): ConfigSectionDef => ({
    defaultOpen: tier === "primary",
    description,
    id,
    keys: typeof keys === "string" ? keys.split(" ") : keys,
    tier,
    title,
});

const INSTANCE_SECTIONS: readonly ConfigSectionDef[] = [
    toSection(
        "general",
        "General",
        "primary",
        "Instance availability, description, and organizational tags.",
        "enabled description tags",
    ),
    toSection(
        "runtime",
        "Workspace & Runtime",
        "primary",
        "Working directory, shell execution defaults, and environment variables.",
        "workspace execution env ssh container dockerBinary podmanBinary reverseInviteReservation",
    ),
    toSection(
        "security",
        "Security & Approval",
        "secondary",
        "Command restrictions, sandbox boundaries, and approval rules.",
        "security approvalPolicy",
    ),
    toSection(
        "integrations",
        "Extensions & Tools",
        "secondary",
        "Enabled extensions, MCP servers, and scheduled tool integrations.",
        "extensions mcp tools",
    ),
    toSection(
        "diagnostics",
        "Diagnostics & Alerts",
        "advanced",
        "Log retention, alert thresholds, and low-level diagnostics.",
        "logs alerts",
    ),
];

const isComputedReadOnly = (name: string, prop?: SchemaProp) =>
    prop?.readOnly === true || name === "effectiveMode" || /^effective[A-Z]/u.test(name);

export function humanizeKey(key: string): string {
    if (LABEL_OVERRIDES[key]) return LABEL_OVERRIDES[key];
    return key
        .replace(/([a-z0-9])([A-Z])/gu, "$1 $2")
        .replace(/[_-]+/gu, " ")
        .trim()
        .split(/\s+/u)
        .map((w) => {
            const l = w.toLowerCase();
            return ACRONYMS.has(l) ? l.toUpperCase() : l.charAt(0).toUpperCase() + l.slice(1);
        })
        .join(" ");
}

const isNullable = (prop?: SchemaProp) =>
    Boolean(
        prop &&
        ((Array.isArray(prop.type) && prop.type.includes("null")) ||
            (prop.anyOf ?? prop.oneOf)?.some((v) => v.type === "null")),
    );

function unwrapNullable(prop?: SchemaProp): SchemaProp | undefined {
    const variants = prop?.anyOf ?? prop?.oneOf;
    if (!prop || !Array.isArray(variants) || variants.length === 0) return prop;
    const nonNull = variants.filter((v) => v.type !== "null");
    return nonNull.length === 1 && nonNull.length < variants.length
        ? {
              ...nonNull[0],
              ...(prop.description && !nonNull[0]!.description
                  ? { description: prop.description }
                  : {}),
              ...(prop.readOnly ? { readOnly: true } : {}),
          }
        : prop;
}

const hasUnion = (u?: SchemaProp) =>
    Boolean((u?.oneOf?.length ?? 0) > 0 || (u?.anyOf?.length ?? 0) > 0);
const isStringType = (prop?: SchemaProp) => {
    const u = unwrapNullable(prop);
    return Boolean(
        u &&
        !u.oneOf &&
        !u.anyOf &&
        !u.properties &&
        (u.type === "string" ||
            (Array.isArray(u.type) &&
                u.type.includes("string") &&
                u.type.every((t) => t === "string" || t === "null"))),
    );
};

function primaryType(u?: SchemaProp, sample?: JsonValue): string {
    const t = u?.type;
    if (typeof t === "string") return t;
    const nonNull = Array.isArray(t) ? t.find((x) => x !== "null") : undefined;
    if (nonNull) return nonNull;
    return Array.isArray(sample)
        ? "array"
        : Input.isRecord(sample)
          ? "object"
          : typeof sample === "boolean" || typeof sample === "number"
            ? typeof sample
            : "string";
}

const isStringArray = (u?: SchemaProp, sample?: JsonValue) =>
    u?.items
        ? isStringType(u.items)
        : !hasUnion(u) &&
          Array.isArray(sample) &&
          sample.length > 0 &&
          sample.every((x) => typeof x === "string");

const isStringRecord = (name: string, u?: SchemaProp) =>
    name === "env" ||
    Boolean(
        u &&
        !u.properties &&
        !hasUnion(u) &&
        typeof u.additionalProperties === "object" &&
        isStringType(u.additionalProperties),
    );

const isComplexJson = (name: string, u?: SchemaProp, sample?: JsonValue) =>
    hasUnion(u) ||
    (!isStringRecord(name, u) &&
        Boolean(
            u &&
            !u.properties &&
            u.type === "object" &&
            u.additionalProperties !== undefined &&
            u.additionalProperties !== false,
        )) ||
    (primaryType(u, sample) === "array" && !isStringArray(u, sample));

function describeComplexHint(u?: SchemaProp): string {
    const variants = u?.oneOf ?? u?.anyOf;
    if (Array.isArray(variants) && variants.length > 0) {
        const labels = variants.map((v) =>
            v.const !== undefined
                ? JSON.stringify(v.const)
                : v.properties?.mode?.const !== undefined
                  ? String(v.properties.mode.const)
                  : typeof v.type === "string"
                    ? v.type
                    : "object",
        );
        return `JSON (${labels.join(" | ")})`;
    }
    return u?.type === "array"
        ? "JSON array of structured entries"
        : u?.type === "object" && u.additionalProperties
          ? "JSON object map"
          : "JSON value";
}

function extractSchemaProps(raw: JsonValue | undefined): Readonly<Record<string, SchemaProp>> {
    if (!Input.isRecord(raw)) return {};
    const inner = Input.isRecord(raw.schema) ? raw.schema : raw;
    return Input.isRecord(inner.properties)
        ? (inner.properties as unknown as Readonly<Record<string, SchemaProp>>)
        : {};
}

function attachCoupledFlatAuth(
    targetPatch: Record<string, JsonValue>,
    sourceDraft: Readonly<Record<string, JsonValue>>,
) {
    if (!("auth" in targetPatch || "token" in targetPatch || "oauth2" in targetPatch)) return;
    if (typeof sourceDraft.auth !== "string") return;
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

function computePatch(
    base: Readonly<Record<string, JsonValue>>,
    draft: Readonly<Record<string, JsonValue>>,
    configPath?: string,
    schemaProps?: Readonly<Record<string, SchemaProp>>,
    includeDeletedOptional = false,
): Record<string, JsonValue> {
    const patch: Record<string, JsonValue> = {};
    for (const k of new Set([...Object.keys(base), ...Object.keys(draft)])) {
        const prevVal = base[k];
        const prop = schemaProps?.[k];
        if (!Object.prototype.hasOwnProperty.call(draft, k)) {
            if (prevVal !== undefined && (includeDeletedOptional || !prop || isNullable(prop)))
                patch[k] = null;
            continue;
        }
        const nextVal = draft[k]!;
        if (JSON.stringify(prevVal) === JSON.stringify(nextVal)) continue;
        if (Input.isRecord(prevVal) && Input.isRecord(nextVal) && !WHOLE_OBJECT_PATCH_KEYS.has(k)) {
            const sub = computePatch(
                prevVal,
                nextVal,
                undefined,
                unwrapNullable(prop)?.properties,
                includeDeletedOptional,
            );
            if (Object.keys(sub).length > 0) patch[k] = sub;
        } else {
            patch[k] = nextVal;
        }
    }
    if (configPath === "/config/web") attachCoupledFlatAuth(patch, draft);
    else if (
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

function mergeExternalBase(
    prevBase: Readonly<Record<string, JsonValue>>,
    nextBase: Readonly<Record<string, JsonValue>>,
    currentDraft: Readonly<Record<string, JsonValue>>,
): Record<string, JsonValue> {
    const merged = cloneRecord(nextBase);
    for (const k of new Set([
        ...Object.keys(prevBase),
        ...Object.keys(nextBase),
        ...Object.keys(currentDraft),
    ])) {
        const prevVal = prevBase[k];
        const hasDraft = Object.prototype.hasOwnProperty.call(currentDraft, k);
        const draftVal = currentDraft[k];
        if (JSON.stringify(prevVal) === JSON.stringify(draftVal) && hasDraft === k in prevBase)
            continue;
        if (!hasDraft) delete merged[k];
        else if (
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

const countDiffKeys = (patch: Readonly<Record<string, JsonValue>>): number =>
    Object.values(patch).reduce<number>(
        (acc, v) => acc + (Input.isRecord(v) ? Math.max(1, countDiffKeys(v)) : 1),
        0,
    );

interface ConfigDiffEntry {
    readonly after: JsonValue;
    readonly before: JsonValue | undefined;
    readonly path: string;
}

const SENSITIVE_DIFF_KEY = /token|secret|password|passphrase|apikey|privatekey/iu;

function redactSensitiveValue(val: JsonValue, parentSensitive = false): JsonValue {
    if (parentSensitive) return val === null ? null : MASKED_CONFIG_TOKEN;
    if (Array.isArray(val)) return val.map((item) => redactSensitiveValue(item, false));
    if (Input.isRecord(val)) {
        const out: Record<string, JsonValue> = {};
        for (const [k, v] of Object.entries(val)) {
            out[k] = redactSensitiveValue(v, SENSITIVE_DIFF_KEY.test(k));
        }
        return out;
    }
    return val;
}

function collectDiffEntries(
    base: Readonly<Record<string, JsonValue>>,
    patch: Readonly<Record<string, JsonValue>>,
    prefix: readonly string[] = [],
): ConfigDiffEntry[] {
    const out: ConfigDiffEntry[] = [];
    for (const [k, nextVal] of Object.entries(patch)) {
        const path = [...prefix, k];
        const prevVal = base[k];
        if (JSON.stringify(prevVal) === JSON.stringify(nextVal)) continue;
        if (Input.isRecord(prevVal) && Input.isRecord(nextVal)) {
            const nextObj = WHOLE_OBJECT_PATCH_KEYS.has(k)
                ? computePatch(prevVal, nextVal, undefined, undefined, true)
                : nextVal;
            const sub = collectDiffEntries(prevVal, nextObj, path);
            if (sub.length > 0) {
                out.push(...sub);
                continue;
            }
        }
        out.push({ after: nextVal, before: prevVal, path: path.join(".") });
    }
    return out;
}

function formatDiffValue(val: JsonValue | undefined, path: string, beforeVal?: JsonValue): string {
    if (val === undefined) return "unset";
    const sensitive =
        beforeVal === MASKED_CONFIG_TOKEN ||
        path.split(".").some((seg) => SENSITIVE_DIFF_KEY.test(seg));
    const raw = JSON.stringify(redactSensitiveValue(val, sensitive));
    return raw.length > 64 ? `${raw.slice(0, 61)}…` : raw;
}

const cloneRecord = (v: JsonValue | undefined): Record<string, JsonValue> =>
    Input.isRecord(v) ? (JSON.parse(JSON.stringify(v)) as Record<string, JsonValue>) : {};

function getAtPath(
    obj: Readonly<Record<string, JsonValue>>,
    path: readonly string[],
): JsonValue | undefined {
    let cur: JsonValue | undefined = obj;
    for (const seg of path) {
        if (!Input.isRecord(cur)) return undefined;
        cur = cur[seg];
    }
    return cur;
}

const isVisibleForProvider = (name: string, provider?: string) =>
    !provider ||
    (!INSTANCE_META_KEYS.has(name) &&
        (!FIELD_ALLOWED_PROVIDERS[name] || FIELD_ALLOWED_PROVIDERS[name]!.includes(provider)));

const isNestedGroup = (name: string, val: JsonValue | undefined, prop?: SchemaProp) => {
    const u = unwrapNullable(prop);
    if (isStringRecord(name, u) || isComplexJson(name, u, val) || primaryType(u, val) !== "object")
        return false;
    return (
        Object.keys(u?.properties ?? {}).length > 0 ||
        (u === undefined && Input.isRecord(val) && Object.keys(val).length > 0)
    );
};

function categorizeSections(
    allTopKeys: readonly string[],
    draft: Readonly<Record<string, JsonValue>>,
    schemaProps: Readonly<Record<string, SchemaProp>>,
    isInstanceConfig: boolean,
) {
    if (isInstanceConfig) {
        const available = new Set(allTopKeys);
        const assigned = new Set<string>();
        const sections: { readonly def: ConfigSectionDef; readonly keys: readonly string[] }[] = [];
        for (const def of INSTANCE_SECTIONS) {
            const matched = def.keys.filter((k) => available.has(k));
            for (const k of matched) assigned.add(k);
            if (matched.length > 0) sections.push({ def, keys: matched });
        }
        const leftovers = allTopKeys.filter((k) => !assigned.has(k)).sort();
        if (leftovers.length > 0) {
            const idx = sections.findIndex((s) => s.def.id === "diagnostics");
            if (idx >= 0)
                sections[idx] = {
                    def: sections[idx]!.def,
                    keys: [...sections[idx]!.keys, ...leftovers],
                };
            else
                sections.push({
                    def: toSection(
                        "other",
                        "Advanced",
                        "advanced",
                        "Additional configuration options.",
                        leftovers,
                    ),
                    keys: leftovers,
                });
        }
        return sections;
    }
    const buckets: Record<ConfigSectionDef["tier"], string[]> = {
        advanced: [],
        primary: [],
        secondary: [],
    };
    for (const k of [...allTopKeys].sort()) {
        if (GENERIC_ADVANCED_KEYS.has(k.toLowerCase())) buckets.advanced.push(k);
        else if (isNestedGroup(k, draft[k], schemaProps[k])) buckets.secondary.push(k);
        else buckets.primary.push(k);
    }
    return [
        toSection(
            "primary",
            "Core Settings",
            "primary",
            "Core settings that control primary behavior.",
            buckets.primary,
        ),
        toSection(
            "features",
            "Feature Sections",
            "secondary",
            "Feature-specific configuration sections.",
            buckets.secondary,
        ),
        toSection(
            "advanced",
            "Advanced & Diagnostics",
            "advanced",
            "Diagnostics, logging, and low-level tuning.",
            buckets.advanced,
        ),
    ]
        .filter((def) => def.keys.length > 0)
        .map((def) => ({ def, keys: def.keys }));
}

interface FieldEditorCtx {
    readonly base: Readonly<Record<string, JsonValue>>;
    readonly jsonErrors: Readonly<Record<string, string>>;
    onDelete(path: readonly string[]): void;
    onJsonError(fieldKey: string, err?: string): void;
    onSet(path: readonly string[], value: JsonValue): void;
    readonly readOnly: boolean;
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
    const hasMethod = (name: string) =>
        embedded || Boolean(ctx.detail?.methods.some((m) => m.name === name && m.allowed));
    const [hasSchemaMethod, hasUpdateMethod, hasValidateMethod] = [
        hasMethod("schema"),
        hasMethod("update"),
        hasMethod("validate"),
    ];
    const isInstanceConfig = /^\/config\/instances\/[^/]+$/u.test(configPath);
    const instanceConfigName = isInstanceConfig
        ? configPath.slice("/config/instances/".length)
        : undefined;
    const isExtensionConfig = /^\/config\/extensions\/[^/]+$/u.test(configPath);

    const embeddedQuery = P.useRpcQuery(
        async () => ({
            path: configPath,
            snap: await ctxRef.current.invoke(configPath, "get", {}),
        }),
        [configPath],
        embedded,
    );
    const schemaQuery = P.useRpcQuery(
        async () => ({
            path: configPath,
            props: await ctxRef.current
                .invoke(configPath, "schema", {})
                .then(extractSchemaProps)
                .catch(() => ({}) as Readonly<Record<string, SchemaProp>>),
        }),
        [configPath],
        hasSchemaMethod,
    );
    const extDomainsQuery = P.useListQuery(ctx, "/config/extensions", "list", {
        enabled: !embedded && configPath === "/config/extensions",
        optional: true,
    });
    const schemaProps =
        hasSchemaMethod && schemaQuery.data?.path === configPath ? schemaQuery.data.props : {};
    const extensionConfigDomains =
        !embedded && configPath === "/config/extensions"
            ? (extDomainsQuery.data ?? [])
                  .map((e) => P.optStr(e.id))
                  .filter((id): id is string => id !== undefined)
            : [];
    const effectiveSnapshot = embedded
        ? embeddedQuery.data?.path === configPath
            ? embeddedQuery.data.snap
            : undefined
        : ctx.stateSnapshot;
    const effectiveStateError = embedded ? embeddedQuery.error : ctx.stateError;
    const [base, setBase] = useState<Record<string, JsonValue>>(() =>
        cloneRecord(effectiveSnapshot),
    );
    const [draft, setDraft] = useState<Record<string, JsonValue>>(() =>
        cloneRecord(effectiveSnapshot),
    );
    const [jsonErrors, setJsonErrors] = useState<Readonly<Record<string, string>>>({});
    const action = P.useAsyncAction(ctx.disabled);
    const saving = action.busyKey === "save" || action.busyKey === "validate";
    const [restartRequired, setRestartRequired] = useState(false);
    const [instanceReloadRequired, setInstanceReloadRequired] = useState(false);
    const [sectionOpenOverrides, setSectionOpenOverrides] = useState<
        Readonly<Record<string, boolean>>
    >({});
    const syncedPathRef = useRef(configPath);
    const baseRef = useRef(base);
    const draftRef = useRef(draft);
    draftRef.current = draft;
    const provider = isInstanceConfig ? P.optStr(draft.provider) : undefined;

    useEffect(() => {
        const nextBase = cloneRecord(effectiveSnapshot);
        if (syncedPathRef.current !== configPath) {
            syncedPathRef.current = configPath;
            baseRef.current = nextBase;
            setBase(nextBase);
            setDraft(nextBase);
            setJsonErrors({});
            action.setError(undefined);
            action.setNotice(undefined);
            setRestartRequired(false);
            setInstanceReloadRequired(false);
            setSectionOpenOverrides({});
            return;
        }
        const merged = mergeExternalBase(baseRef.current, nextBase, draftRef.current);
        baseRef.current = nextBase;
        setBase(nextBase);
        setDraft(merged);
    }, [configPath, effectiveSnapshot]);

    const patch = useMemo(
        () => computePatch(base, draft, configPath, schemaProps, isExtensionConfig),
        [base, configPath, draft, isExtensionConfig, schemaProps],
    );
    const dirtyCount = useMemo(() => countDiffKeys(patch), [patch]);
    const diffEntries = useMemo(
        () => (dirtyCount > 0 ? collectDiffEntries(base, patch) : []),
        [base, dirtyCount, patch],
    );
    const hasJsonErrors = Object.keys(jsonErrors).length > 0;
    const effectiveRestartRequired =
        restartRequired ||
        (["/config/network", "/config/mcp", "/config/web"].includes(configPath) &&
            Input.isRecord(effectiveSnapshot) &&
            effectiveSnapshot.restartControlRequired === true);
    useUnsavedChangesGuard(dirtyCount > 0, "Discard unsaved configuration changes?");

    const canSave = hasUpdateMethod && dirtyCount > 0 && !hasJsonErrors && !saving && !ctx.disabled;
    const handleSave = async () => {
        if (!canSave) return;
        setRestartRequired(false);
        setInstanceReloadRequired(false);
        const submittedDraft = cloneRecord(draftRef.current);
        await action.run(
            "save",
            async () => {
                const result = await ctxRef.current.invoke(
                    configPath,
                    "update",
                    isExtensionConfig ? submittedDraft : patch,
                );
                baseRef.current = submittedDraft;
                setBase(submittedDraft);
                const restartNeeded =
                    Input.isRecord(result) && result.restartControlRequired === true;
                const reloadNeeded = Input.isRecord(result) && result.reloadRequired === true;
                setRestartRequired(restartNeeded);
                setInstanceReloadRequired(Boolean(isInstanceConfig && reloadNeeded));
                if (embedded) await embeddedQuery.reload();
                void domains.config.refresh();
                await ctxRef.current.refresh();
                return restartNeeded
                    ? " Restart Control to apply listener/network changes."
                    : reloadNeeded
                      ? " Restart the instance to apply changes."
                      : "";
            },
            (suffix) => `Saved ${dirtyCount} changed field${dirtyCount === 1 ? "" : "s"}.${suffix}`,
        );
    };
    const saveRef = useRef({ canSave, handleSave });
    saveRef.current = { canSave, handleSave };

    useEffect(() => {
        const onKey = (e: KeyboardEvent) => {
            if (
                (e.metaKey || e.ctrlKey) &&
                e.key.toLowerCase() === "s" &&
                saveRef.current.canSave
            ) {
                e.preventDefault();
                void saveRef.current.handleSave();
            }
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    }, []);

    const allTopKeys = useMemo(() => {
        const raw = Array.from(
            new Set([...Object.keys(draft), ...Object.keys(schemaProps)]),
        ).filter((k) => k !== "restartControlRequired");
        return isInstanceConfig ? raw.filter((k) => isVisibleForProvider(k, provider)) : raw;
    }, [draft, isInstanceConfig, provider, schemaProps]);
    const categorizedSections = useMemo(
        () => categorizeSections(allTopKeys, draft, schemaProps, isInstanceConfig),
        [allTopKeys, draft, isInstanceConfig, schemaProps],
    );

    if (
        (!embedded && ctx.node.header?.status === "error") ||
        (Input.isRecord(effectiveSnapshot) && effectiveSnapshot.status === "error") ||
        (embedded && effectiveStateError !== undefined)
    ) {
        const msg =
            (Input.isRecord(effectiveSnapshot) ? P.optStr(effectiveSnapshot.error) : undefined) ??
            effectiveStateError ??
            "Configuration failed to load.";
        return (
            <P.Stack>
                <P.Banner tone="deny">
                    <strong>Configuration Load Error</strong> — {msg}
                </P.Banner>
                <P.Empty>
                    Fix the underlying config file or inspect the raw payload with{" "}
                    <code>{"{ } Raw"}</code>.
                </P.Empty>
            </P.Stack>
        );
    }

    if (effectiveSnapshot === undefined && Object.keys(draft).length === 0) {
        if (!embedded && ctx.node.header?.kind === "collection") {
            const childByPath = new Map(
                ctx.node.children
                    .filter((c) => !c.path.endsWith("/events"))
                    .map((c) => [c.path, c.name]),
            );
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
                <P.Stack>
                    {entries.length > 0 ? (
                        <P.Pills>
                            {entries.map(([path, label]) => (
                                <ActionBtn
                                    key={path}
                                    onClick={() => ctx.navigate(path)}
                                    variant="pill"
                                >
                                    <span>{label}</span>
                                    <Muted>→</Muted>
                                </ActionBtn>
                            ))}
                        </P.Pills>
                    ) : (
                        <P.Banner className="explorer-banner-row" tone="warn">
                            <span>
                                No individual configuration entries are stored under{" "}
                                <code>{configPath}</code> yet.
                            </span>
                            {configPath === "/config/extensions" && (
                                <ActionBtn
                                    label="Manage Extensions →"
                                    onClick={() => ctx.navigate("/extensions")}
                                />
                            )}
                        </P.Banner>
                    )}
                </P.Stack>
            );
        }
        return <P.Empty>Loading configuration…</P.Empty>;
    }

    const mutateDraft = (path: readonly string[], mode: "delete" | "set", value?: JsonValue) => {
        setDraft((prev) => {
            const next = cloneRecord(prev);
            let cur: Record<string, JsonValue> = next;
            for (let i = 0; i < path.length - 1; i++) {
                const seg = path[i]!;
                if (!Input.isRecord(cur[seg])) {
                    if (mode === "delete") return prev;
                    cur[seg] = {};
                }
                cur = cur[seg] as Record<string, JsonValue>;
            }
            if (mode === "delete") delete cur[path[path.length - 1]!];
            else cur[path[path.length - 1]!] = value!;
            return next;
        });
        action.setNotice(undefined);
    };

    const editor: FieldEditorCtx = {
        base,
        jsonErrors,
        onDelete: (path) => mutateDraft(path, "delete"),
        onJsonError: (fieldKey, err) =>
            setJsonErrors((prev) => {
                if (!err && !(fieldKey in prev)) return prev;
                const next = { ...prev };
                if (err) next[fieldKey] = err;
                else delete next[fieldKey];
                return next;
            }),
        onSet: (path, val) => mutateDraft(path, "set", val),
        readOnly: !hasUpdateMethod || saving || Boolean(ctx.disabled),
    };

    const renderRestartBanner = (
        key: string,
        label: string,
        body: React.ReactNode,
        notice: string,
        task: () => Promise<void>,
    ) => (
        <P.Banner className="explorer-banner-row" tone="warn">
            <span>{body}</span>
            <P.InlineConfirmButton
                busyLabel="Restarting…"
                confirmLabel="Confirm Restart"
                disabled={action.busy}
                isBusy={action.busyKey === key}
                label={label}
                onConfirm={() => void action.run(key, task, notice)}
            />
        </P.Banner>
    );

    const renderSection = ({ def, keys }: (typeof categorizedSections)[number]) => {
        const body = (
            <div className="explorer-config-card">
                <ConfigFieldTree
                    depth={0}
                    editor={editor}
                    keys={keys}
                    obj={draft}
                    prefix={[]}
                    props={schemaProps}
                />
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
                            <p className="explorer-config-tier-desc">{def.description}</p>
                        </div>
                        <Tag tone="accent">Core</Tag>
                    </div>
                    {body}
                </section>
            );
        }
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
                open={sectionOpenOverrides[def.id] ?? def.defaultOpen}
            >
                <summary className="explorer-config-tier-summary">
                    <span className="explorer-config-summary-left">
                        <P.ChevronIcon />
                        <span className="explorer-config-tier-summary-text">
                            <span className="explorer-config-tier-title">{def.title}</span>
                            <span className="explorer-config-tier-desc">{def.description}</span>
                        </span>
                    </span>
                    <span className="explorer-config-summary-right">
                        <Tag>
                            {keys.length} {keys.length === 1 ? "group" : "groups"}
                        </Tag>
                    </span>
                </summary>
                {body}
            </details>
        );
    };

    return (
        <P.Stack>
            {isInstanceConfig && !embedded && (
                <P.SummaryStrip
                    items={[
                        ["Instance", P.optStr(draft.name) ?? ctx.node.name, { mono: true }],
                        ["Provider", provider ?? "local"],
                        [
                            "Config State",
                            <Tag tone={draft.enabled === false ? "warn" : "allow"}>
                                {draft.enabled === false ? "disabled" : "enabled"}
                            </Tag>,
                        ],
                        typeof draft.createdAt === "string" && ["Created", draft.createdAt],
                    ]}
                />
            )}
            <div className={`explorer-config-bar sticky${dirtyCount > 0 ? " is-dirty" : ""}`}>
                <Muted>
                    {dirtyCount > 0
                        ? `${dirtyCount} unsaved change${dirtyCount === 1 ? "" : "s"} · Ctrl+S to save`
                        : "All fields synced with current configuration"}
                </Muted>
                {(hasUpdateMethod || hasValidateMethod) && (
                    <div className="explorer-method-actions">
                        {hasValidateMethod && (
                            <ActionBtn
                                disabled={saving || hasJsonErrors || Boolean(ctx.disabled)}
                                label="Validate"
                                onClick={() =>
                                    !hasJsonErrors &&
                                    void action.run(
                                        "validate",
                                        () =>
                                            ctx.invoke(
                                                configPath,
                                                "validate",
                                                isExtensionConfig
                                                    ? draft
                                                    : dirtyCount > 0
                                                      ? patch
                                                      : draft,
                                            ),
                                        "Configuration is valid.",
                                    )
                                }
                                variant="tonal"
                            />
                        )}
                        {dirtyCount > 0 && (
                            <ActionBtn
                                disabled={saving}
                                label="Reset"
                                onClick={() => {
                                    setDraft(cloneRecord(base));
                                    setJsonErrors({});
                                    action.setError(undefined);
                                    action.setNotice(undefined);
                                }}
                                variant="tonal"
                            />
                        )}
                        {hasUpdateMethod && (
                            <ActionBtn
                                busy={saving}
                                busyLabel="Saving…"
                                disabled={
                                    dirtyCount === 0 || hasJsonErrors || Boolean(ctx.disabled)
                                }
                                label="Save Changes"
                                onClick={() => void handleSave()}
                                variant="exec"
                            />
                        )}
                    </div>
                )}
            </div>
            {diffEntries.length > 0 && (
                <details className="explorer-config-diff" open>
                    <summary className="explorer-config-diff-summary">
                        <span>Pending changes ({diffEntries.length})</span>
                        <Muted>{diffEntries.map((d) => d.path).join(", ")}</Muted>
                    </summary>
                    <div className="explorer-config-diff-list">
                        {diffEntries.map((entry) => (
                            <div className="explorer-config-diff-row" key={entry.path}>
                                <code className="explorer-mono">{entry.path}</code>
                                <span className="explorer-diff-before explorer-mono">
                                    {formatDiffValue(entry.before, entry.path, entry.before)}
                                </span>
                                <span className="explorer-muted">→</span>
                                <span className="explorer-diff-after explorer-mono">
                                    {formatDiffValue(entry.after, entry.path, entry.before)}
                                </span>
                            </div>
                        ))}
                    </div>
                </details>
            )}
            <P.ActionBanners error={action.error} notice={action.notice} />
            {effectiveRestartRequired &&
                renderRestartBanner(
                    "restart-control",
                    "Restart Control",
                    "Control server restart is required for these configuration changes to take effect.",
                    "Control server restart requested.",
                    async () => {
                        await ctxRef.current.invoke("/control/server", "restart", {});
                        setRestartRequired(false);
                    },
                )}
            {instanceReloadRequired &&
                instanceConfigName &&
                renderRestartBanner(
                    "restart-instance",
                    "Restart Instance",
                    <>
                        Restart instance <code>{instanceConfigName}</code> to apply these
                        configuration changes.
                    </>,
                    `Instance "${instanceConfigName}" restarted.`,
                    async () => {
                        await runInstanceProcess(domains, instanceConfigName, "restart");
                        setInstanceReloadRequired(false);
                        await domains.instances.refresh();
                        await ctxRef.current.refresh();
                    },
                )}
            {categorizedSections.length > 1 && (
                <div aria-label="Config sections" className="explorer-config-jump-bar">
                    {categorizedSections.map(({ def }) => (
                        <ActionBtn
                            key={def.id}
                            label={def.title}
                            onClick={() => {
                                if (def.tier !== "primary")
                                    setSectionOpenOverrides((p) => ({ ...p, [def.id]: true }));
                                document
                                    .getElementById(`cfg-sec-${def.id}`)
                                    ?.scrollIntoView?.({ behavior: "smooth", block: "start" });
                            }}
                        />
                    ))}
                </div>
            )}
            <div className="explorer-config-form">{categorizedSections.map(renderSection)}</div>
        </P.Stack>
    );
}

function ConfigScalarField(p: {
    readonly editor: FieldEditorCtx;
    readonly fieldPath: readonly string[];
    readonly name: string;
    readonly prop?: SchemaProp;
    readonly val: JsonValue | undefined;
}) {
    const { editor: ed, fieldPath, name, prop, val } = p;
    const fieldKey = fieldPath.join(".");
    const u = unwrapNullable(prop);
    const kind = primaryType(u, val);
    const label = humanizeKey(name);
    const dirtyCls =
        JSON.stringify(getAtPath(ed.base, fieldPath)) !== JSON.stringify(val) ? " is-dirty" : "";
    const complexJson = isComplexJson(name, u, val);
    const hint =
        u?.description ?? FIELD_HINTS[name] ?? (complexJson ? describeComplexHint(u) : undefined);
    const labelEl = (
        <span className="explorer-config-label">
            <span className="explorer-config-label-title">{label}</span>
            {hint && <Muted>{hint}</Muted>}
        </span>
    );
    const wrapDiv = (body: React.ReactNode, wide = false, dirty = true) => (
        <div className={`explorer-config-field${wide ? " wide" : ""}${dirty ? dirtyCls : ""}`}>
            {labelEl}
            {body}
        </div>
    );

    if (isComputedReadOnly(name, u))
        return wrapDiv(
            <div className="explorer-config-readonly-value">
                <span className="explorer-mono">
                    {val === undefined || val === null ? "—" : String(val)}
                </span>
                <Tag>Computed</Tag>
            </div>,
            false,
            false,
        );
    if (kind === "boolean")
        return wrapDiv(
            <P.CheckboxRow
                checked={Boolean(val)}
                className="check-field"
                disabled={ed.readOnly}
                label={val ? "Enabled" : "Disabled"}
                onChange={(v) => ed.onSet(fieldPath, v)}
            />,
        );
    if (!complexJson && kind === "array" && isStringArray(u, val)) {
        const items = Array.isArray(val) ? val.map(String) : [];
        return wrapDiv(
            <StringListFieldInput
                disabled={ed.readOnly}
                onChange={(next) => ed.onSet(fieldPath, [...next])}
                placeholder={
                    name === "env"
                        ? "Add KEY=VALUE and press Enter"
                        : `Add ${label.toLowerCase()} item and press Enter`
                }
                values={items}
            />,
            items.length > 0 || name === "remote",
        );
    }
    if (!complexJson && isStringRecord(name, u)) {
        const rec: Record<string, string> = {};
        if (Input.isRecord(val)) {
            for (const [rk, rv] of Object.entries(val))
                if (rv !== undefined && rv !== null) rec[rk] = String(rv);
        }
        return wrapDiv(
            <KeyValueFieldInput
                disabled={ed.readOnly}
                onChange={(next) => ed.onSet(fieldPath, next)}
                values={rec}
            />,
            true,
        );
    }
    if (complexJson || kind === "array" || kind === "object")
        return wrapDiv(
            <JsonFieldInput
                ariaLabel={`${label} JSON`}
                disabled={ed.readOnly}
                error={ed.jsonErrors[fieldKey]}
                onChange={(parsed) => (
                    ed.onJsonError(fieldKey, undefined),
                    ed.onSet(fieldPath, parsed)
                )}
                onError={(err) => ed.onJsonError(fieldKey, err)}
                value={val}
            />,
            true,
        );

    const nullable = isNullable(prop);
    const clear = () => (nullable ? ed.onSet(fieldPath, null) : ed.onDelete(fieldPath));
    const enumVals = u?.enum;

    return (
        <label className={`explorer-config-field${dirtyCls}`}>
            {labelEl}
            {enumVals && enumVals.length > 0 ? (
                <P.CompactSelect
                    disabled={ed.readOnly}
                    onChange={(v) => (v === "" ? clear() : ed.onSet(fieldPath, v))}
                    options={enumVals.map(String)}
                    placeholder={
                        nullable || val === undefined || val === null ? "— Unset —" : undefined
                    }
                    value={val === undefined || val === null ? "" : String(val)}
                />
            ) : kind === "number" || kind === "integer" ? (
                <P.CompactInput
                    disabled={ed.readOnly}
                    onChange={(v) => {
                        if (v === "") clear();
                        else if (Number.isFinite(Number(v))) ed.onSet(fieldPath, Number(v));
                    }}
                    type="number"
                    value={typeof val === "number" ? String(val) : ""}
                />
            ) : (
                <P.CompactInput
                    disabled={ed.readOnly}
                    onChange={(v) => {
                        if (v !== "") ed.onSet(fieldPath, v);
                        else if (nullable || (u?.minLength !== undefined && u.minLength > 0))
                            clear();
                        else ed.onSet(fieldPath, "");
                    }}
                    placeholder={name === "description" ? "Short human-readable note…" : undefined}
                    value={val === undefined || val === null ? "" : String(val)}
                />
            )}
        </label>
    );
}

function ConfigFieldTree(p: {
    readonly depth: number;
    readonly editor: FieldEditorCtx;
    readonly keys: readonly string[];
    readonly obj: Readonly<Record<string, JsonValue>>;
    readonly prefix: readonly string[];
    readonly props: Readonly<Record<string, SchemaProp>>;
}) {
    const scalars: string[] = [];
    const groups: string[] = [];
    for (const name of p.keys)
        (isNestedGroup(name, p.obj[name], p.props[name]) ? groups : scalars).push(name);
    return (
        <>
            {scalars.length > 0 && (
                <div className="explorer-config-grid">
                    {scalars.map((name) => {
                        const fieldPath = [...p.prefix, name];
                        return (
                            <ConfigScalarField
                                editor={p.editor}
                                fieldPath={fieldPath}
                                key={fieldPath.join(".")}
                                name={name}
                                prop={p.props[name]}
                                val={p.obj[name]}
                            />
                        );
                    })}
                </div>
            )}
            {groups.map((name) => {
                const subObj = Input.isRecord(p.obj[name]) ? p.obj[name] : {};
                const subProps = unwrapNullable(p.props[name])?.properties ?? {};
                const subPath = [...p.prefix, name];
                const subKeys = Array.from(
                    new Set([...Object.keys(subObj), ...Object.keys(subProps)]),
                ).sort();
                const countLabel = `${subKeys.length} setting${subKeys.length === 1 ? "" : "s"}`;
                const tree = (
                    <ConfigFieldTree
                        depth={p.depth + 1}
                        editor={p.editor}
                        keys={subKeys}
                        obj={subObj}
                        prefix={subPath}
                        props={subProps}
                    />
                );
                return p.depth > 0 ? (
                    <div className="explorer-config-nested-section" key={subPath.join(".")}>
                        <div className="explorer-config-subhead">
                            <span className="explorer-config-subhead-title">
                                {humanizeKey(name)}
                            </span>
                            <Muted>{countLabel}</Muted>
                        </div>
                        {tree}
                    </div>
                ) : (
                    <details className="explorer-config-group" key={subPath.join(".")}>
                        <summary className="explorer-config-group-title">
                            <span className="explorer-config-summary-left">
                                <P.ChevronIcon />
                                <span>{humanizeKey(name)}</span>
                            </span>
                            <span className="explorer-config-group-meta">{countLabel}</span>
                        </summary>
                        <div className="explorer-config-group-body">{tree}</div>
                    </details>
                );
            })}
        </>
    );
}

function StringListFieldInput(p: {
    disabled: boolean;
    onChange(next: readonly string[]): void;
    placeholder: string;
    values: readonly string[];
}) {
    const [draftItem, setDraftItem] = useState("");
    const commit = () => {
        const parts = draftItem
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean);
        if (parts.length === 0) return;
        p.onChange([...p.values, ...parts.filter((part) => !p.values.includes(part))]);
        setDraftItem("");
    };
    return (
        <div className="explorer-chip-editor">
            {p.values.length > 0 && (
                <div className="explorer-chip-list">
                    {p.values.map((item) => (
                        <span className="explorer-chip" key={item}>
                            <span className="explorer-mono">{item}</span>
                            {!p.disabled && (
                                <button
                                    aria-label={`Remove ${item}`}
                                    className="explorer-chip-remove"
                                    onClick={() => p.onChange(p.values.filter((v) => v !== item))}
                                    type="button"
                                >
                                    ×
                                </button>
                            )}
                        </span>
                    ))}
                </div>
            )}
            <div className="explorer-chip-add">
                <P.CompactInput
                    disabled={p.disabled}
                    onChange={setDraftItem}
                    onEnter={commit}
                    placeholder={p.placeholder}
                    value={draftItem}
                />
                <ActionBtn
                    disabled={p.disabled || !draftItem.trim()}
                    label="+ Add"
                    onClick={commit}
                    variant="tonal"
                />
            </div>
        </div>
    );
}

function KeyValueFieldInput(p: {
    disabled: boolean;
    onChange(next: Record<string, string>): void;
    values: Readonly<Record<string, string>>;
}) {
    const form = P.useFormState({ k: "", v: "" });
    const entries = Object.entries(p.values);
    const addPair = () => {
        const k = form.values.k.trim();
        if (!k) return;
        p.onChange({ ...p.values, [k]: form.values.v });
        form.reset();
    };
    return (
        <div className="explorer-kv-editor">
            {entries.length > 0 && (
                <div className="explorer-kv-rows">
                    {entries.map(([k, v]) => (
                        <div className="explorer-kv-row" key={k}>
                            <code className="explorer-kv-key explorer-mono" title={k}>
                                {k}
                            </code>
                            <P.CompactInput
                                ariaLabel={`Value for ${k}`}
                                className="explorer-kv-val"
                                disabled={p.disabled}
                                onChange={(next) => p.onChange({ ...p.values, [k]: next })}
                                value={v}
                            />
                            {!p.disabled && (
                                <ActionBtn
                                    ariaLabel={`Remove ${k}`}
                                    danger
                                    label="Remove"
                                    onClick={() => {
                                        const next = { ...p.values };
                                        delete next[k];
                                        p.onChange(next);
                                    }}
                                />
                            )}
                        </div>
                    ))}
                </div>
            )}
            <div className="explorer-chip-add">
                <P.CompactInput
                    disabled={p.disabled}
                    onChange={(v) => form.setField("k", v)}
                    onEnter={addPair}
                    placeholder="KEY"
                    value={form.values.k}
                />
                <P.CompactInput
                    disabled={p.disabled}
                    onChange={(v) => form.setField("v", v)}
                    onEnter={addPair}
                    placeholder="value"
                    value={form.values.v}
                />
                <ActionBtn
                    disabled={p.disabled || !form.values.k.trim()}
                    label="+ Add"
                    onClick={addPair}
                    variant="tonal"
                />
            </div>
        </div>
    );
}

function JsonFieldInput(p: {
    ariaLabel?: string;
    disabled: boolean;
    error?: string;
    onChange(val: JsonValue): void;
    onError(err?: string): void;
    value: JsonValue | undefined;
}) {
    const serialized = JSON.stringify(p.value ?? null, null, 2);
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
                aria-label={p.ariaLabel}
                className="explorer-try-textarea"
                disabled={p.disabled}
                onBlur={() => (
                    (focusedRef.current = false),
                    !p.error && text !== serialized && setText(serialized)
                )}
                onChange={(e) => {
                    const next = e.target.value;
                    setText(next);
                    try {
                        const parsed = JSON.parse(next) as JsonValue;
                        lastEmittedRef.current = JSON.stringify(parsed ?? null, null, 2);
                        p.onChange(parsed);
                    } catch (err) {
                        p.onError(Errors.message(err));
                    }
                }}
                onFocus={() => void (focusedRef.current = true)}
                rows={Math.min(8, Math.max(3, text.split("\n").length))}
                spellCheck={false}
                value={text}
            />
            {p.error && <span className="explorer-field-err">{p.error}</span>}
        </div>
    );
}

const DEFAULT_CONFIG_SECTIONS: readonly (readonly [string, string, string])[] = [
    ["/config/control", "Control", "Core control defaults and log level."],
    ["/config/mcp", "MCP", "MCP HTTP listener, OAuth approval mode, and output budget."],
    ["/config/web", "Web", "Web UI listener, public URL, and authentication."],
    ["/config/network", "Network", "Unified/legacy listeners, direct transport, and ICE settings."],
    ["/config/instances", "Instances", "Per-instance runtime, security, and provider settings."],
    ["/config/extensions", "Extensions", "Extension configuration domains."],
];

export function ConfigRootView({ ctx }: { ctx: ExplorerNodeContext }) {
    const domains = useWebDomains();
    const action = P.useAsyncAction(ctx.disabled);
    const canReload = Boolean(ctx.detail?.methods.some((m) => m.name === "reload" && m.allowed));
    const childPaths = new Set(ctx.node.children.map((c) => c.path));
    const extraChildren = ctx.node.children.filter(
        (c) =>
            !c.path.endsWith("/events") &&
            !DEFAULT_CONFIG_SECTIONS.some(([path]) => path === c.path),
    );

    return (
        <P.Stack>
            <div className="explorer-action-bar">
                {canReload && (
                    <ActionBtn
                        busy={action.busyKey === "reload"}
                        busyLabel="Reloading…"
                        disabled={Boolean(ctx.disabled)}
                        label="Reload from disk"
                        onClick={() =>
                            void action.run(
                                "reload",
                                async () => {
                                    await ctx.invoke("/config", "reload", {});
                                    void domains.config.refresh();
                                    await ctx.refresh();
                                },
                                "Reloaded configuration from disk.",
                            )
                        }
                        primary
                        variant="btn"
                    />
                )}
            </div>
            <P.ActionBanners error={action.error} notice={action.notice} />
            <P.ExplorerSection flat title="Configuration Sections">
                <P.Pills>
                    {DEFAULT_CONFIG_SECTIONS.map(([path, title, description]) => (
                        <ActionBtn
                            key={path}
                            onClick={() => ctx.navigate(path)}
                            title={description}
                            variant="pill"
                        >
                            <span>{title}</span>
                            {!childPaths.has(path) && <Muted>·</Muted>}
                            <Muted>→</Muted>
                        </ActionBtn>
                    ))}
                    {extraChildren.map((child) => (
                        <ActionBtn
                            key={child.path}
                            onClick={() => ctx.navigate(child.path)}
                            variant="pill"
                        >
                            <span>{child.name}</span>
                            <Muted>→</Muted>
                        </ActionBtn>
                    ))}
                </P.Pills>
            </P.ExplorerSection>
        </P.Stack>
    );
}

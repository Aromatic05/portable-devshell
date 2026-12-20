import { useEffect, useMemo, useState } from "react";
import { Input, type JsonValue } from "@portable-devshell/shared";

import type { ExplorerNodeContext } from "./Registry.js";

interface SchemaProp {
    readonly description?: string;
    readonly enum?: readonly JsonValue[];
    readonly items?: SchemaProp;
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

function isComputedReadOnlyField(name: string, prop?: SchemaProp): boolean {
    if (prop?.readOnly === true) return true;
    return name === "effectiveMode" || /^effective[A-Z]/u.test(name);
}

function ConfigChevron() {
    return (
        <svg aria-hidden="true" className="explorer-chevron-svg" viewBox="0 0 16 16">
            <path
                d="M6 3.5 10.5 8 6 12.5"
                fill="none"
                stroke="currentColor"
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth="1.6"
            />
        </svg>
    );
}

function humanizeKey(key: string): string {
    if (LABEL_OVERRIDES[key]) return LABEL_OVERRIDES[key];
    const spaced = key
        .replace(/([a-z0-9])([A-Z])/gu, "$1 $2")
        .replace(/[_-]+/gu, " ")
        .trim();
    return spaced
        .split(/\s+/u)
        .map((word) => {
            const lower = word.toLowerCase();
            if (ACRONYMS.has(lower)) return lower.toUpperCase();
            return lower.charAt(0).toUpperCase() + lower.slice(1);
        })
        .join(" ");
}

function primaryType(prop?: SchemaProp, sample?: JsonValue): string {
    const t = prop?.type;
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
    if (prop?.items && primaryType(prop.items) === "string") return true;
    if (Array.isArray(sample)) {
        return sample.every((item) => typeof item === "string");
    }
    return false;
}

function extractSchemaProps(raw: JsonValue | undefined): Readonly<Record<string, SchemaProp>> {
    if (!Input.isRecord(raw)) return {};
    const inner = Input.isRecord(raw.schema) ? raw.schema : raw;
    if (Input.isRecord(inner.properties)) {
        return inner.properties as unknown as Readonly<Record<string, SchemaProp>>;
    }
    return {};
}

function computePatch(
    base: Readonly<Record<string, JsonValue>>,
    draft: Readonly<Record<string, JsonValue>>,
): Record<string, JsonValue> {
    const patch: Record<string, JsonValue> = {};
    for (const [k, nextVal] of Object.entries(draft)) {
        const prevVal = base[k];
        if (JSON.stringify(prevVal) === JSON.stringify(nextVal)) continue;
        if (Input.isRecord(prevVal) && Input.isRecord(nextVal)) {
            const sub = computePatch(prevVal, nextVal);
            if (Object.keys(sub).length > 0) patch[k] = sub;
        } else {
            patch[k] = nextVal;
        }
    }
    return patch;
}

function countDiffKeys(patch: Readonly<Record<string, JsonValue>>): number {
    let count = 0;
    for (const val of Object.values(patch)) {
        if (Input.isRecord(val)) count += countDiffKeys(val);
        else count += 1;
    }
    return count;
}

function cloneRecord(value: JsonValue | undefined): Record<string, JsonValue> {
    if (!Input.isRecord(value)) return {};
    return JSON.parse(JSON.stringify(value)) as Record<string, JsonValue>;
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

const INSTANCE_META_KEYS = new Set(["createdAt", "id", "name", "provider", "version"]);
const PROVIDER_ONLY_FIELDS: Readonly<Record<string, readonly string[]>> = {
    docker: ["container", "docker", "dockerBinary", "image", "mounts", "network"],
    orbstack: ["machine", "orbstack", "orbstackBinary"],
    podman: ["podman", "podmanBinary"],
    reverse: ["peer", "reverse"],
    ssh: ["host", "identityFile", "port", "remote", "ssh", "sshBinary", "user"],
    wsl: ["distro", "wsl", "wslBinary"],
};

function isFieldVisibleForProvider(fieldName: string, provider?: string): boolean {
    if (!provider) return true;
    if (INSTANCE_META_KEYS.has(fieldName)) return false;
    for (const [owner, fields] of Object.entries(PROVIDER_ONLY_FIELDS)) {
        if (owner === provider) continue;
        if (
            fields.some(
                (prefix) =>
                    fieldName === prefix ||
                    fieldName.toLowerCase().startsWith(prefix.toLowerCase()),
            )
        ) {
            return false;
        }
    }
    return true;
}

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
            "host",
            "port",
            "user",
            "identityFile",
            "docker",
            "container",
            "image",
            "mounts",
            "wsl",
            "distro",
            "podman",
            "orbstack",
            "machine",
            "reverse",
            "peer",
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

function isNestedGroup(val: JsonValue | undefined, prop?: SchemaProp): boolean {
    const kind = primaryType(prop, val);
    if (kind !== "object") return false;
    return (
        (Boolean(prop?.properties) && Object.keys(prop?.properties ?? {}).length > 0) ||
        (Input.isRecord(val) && Object.keys(val).length > 0)
    );
}

function countNestedFields(val: JsonValue | undefined, prop?: SchemaProp): number {
    const keys = new Set([
        ...(Input.isRecord(val) ? Object.keys(val) : []),
        ...(prop?.properties ? Object.keys(prop.properties) : []),
    ]);
    return keys.size;
}

export function ConfigEditorView({ ctx }: { ctx: ExplorerNodeContext }) {
    const [schemaProps, setSchemaProps] = useState<Readonly<Record<string, SchemaProp>>>({});
    const [draft, setDraft] = useState<Record<string, JsonValue>>(() =>
        cloneRecord(ctx.stateSnapshot),
    );
    const [jsonErrors, setJsonErrors] = useState<Readonly<Record<string, string>>>({});
    const [saving, setSaving] = useState(false);
    const [saveError, setSaveError] = useState<string | undefined>(undefined);
    const [saveNotice, setSaveNotice] = useState<string | undefined>(undefined);
    const [openedSections, setOpenedSections] = useState<ReadonlySet<string>>(() => new Set());

    const hasSchemaMethod = Boolean(
        ctx.detail?.methods.some((m) => m.name === "schema" && m.allowed),
    );
    const hasUpdateMethod = Boolean(
        ctx.detail?.methods.some((m) => m.name === "update" && m.allowed),
    );
    const hasValidateMethod = Boolean(
        ctx.detail?.methods.some((m) => m.name === "validate" && m.allowed),
    );
    const isInstanceConfig = /^\/config\/instances\/[^/]+$/u.test(ctx.node.path);
    const provider =
        isInstanceConfig && typeof draft.provider === "string" ? draft.provider : undefined;

    useEffect(() => {
        setDraft(cloneRecord(ctx.stateSnapshot));
        setJsonErrors({});
        setSaveError(undefined);
        setSaveNotice(undefined);
    }, [ctx.node.path, ctx.stateSnapshot]);

    useEffect(() => {
        let active = true;
        setSchemaProps({});
        if (!hasSchemaMethod) return;
        void ctx
            .invoke(ctx.node.path, "schema", {})
            .then((res) => {
                if (active) setSchemaProps(extractSchemaProps(res));
            })
            .catch(() => undefined);
        return () => {
            active = false;
        };
    }, [ctx.node.path, hasSchemaMethod]);

    const base = useMemo(() => cloneRecord(ctx.stateSnapshot), [ctx.stateSnapshot]);
    const patch = useMemo(() => computePatch(base, draft), [base, draft]);
    const dirtyCount = useMemo(() => countDiffKeys(patch), [patch]);
    const hasJsonErrors = Object.keys(jsonErrors).length > 0;

    useEffect(() => {
        const onKeyDown = (e: KeyboardEvent) => {
            if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
                if (!hasUpdateMethod || dirtyCount === 0 || hasJsonErrors || saving || ctx.disabled)
                    return;
                e.preventDefault();
                void ctx
                    .invoke(ctx.node.path, "update", patch)
                    .then(() => {
                        setSaveNotice(
                            `Saved ${dirtyCount} changed field${dirtyCount === 1 ? "" : "s"}.`,
                        );
                        return ctx.refresh();
                    })
                    .catch((err: unknown) => {
                        setSaveError(err instanceof Error ? err.message : String(err));
                    });
            }
        };
        window.addEventListener("keydown", onKeyDown);
        return () => window.removeEventListener("keydown", onKeyDown);
    }, [ctx, dirtyCount, hasJsonErrors, hasUpdateMethod, patch, saving]);

    const allTopKeys = useMemo(() => {
        const raw = Array.from(new Set([...Object.keys(draft), ...Object.keys(schemaProps)]));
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
                        def: sections[diagIdx].def,
                        keys: [...sections[diagIdx].keys, ...leftovers],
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
            if (GENERIC_ADVANCED_KEYS.has(k.toLowerCase())) {
                advancedKeys.push(k);
            } else if (isNestedGroup(draft[k], schemaProps[k])) {
                secondaryKeys.push(k);
            } else {
                primaryKeys.push(k);
            }
        }
        const sections: { readonly def: ConfigSectionDef; readonly keys: readonly string[] }[] = [];
        if (primaryKeys.length > 0) {
            sections.push({
                def: {
                    defaultOpen: true,
                    description: "Core settings that control primary behavior.",
                    id: "primary",
                    keys: primaryKeys,
                    tier: "primary",
                    title: "Core Settings",
                },
                keys: primaryKeys,
            });
        }
        if (secondaryKeys.length > 0) {
            sections.push({
                def: {
                    defaultOpen: false,
                    description: "Feature-specific configuration sections.",
                    id: "features",
                    keys: secondaryKeys,
                    tier: "secondary",
                    title: "Feature Sections",
                },
                keys: secondaryKeys,
            });
        }
        if (advancedKeys.length > 0) {
            sections.push({
                def: {
                    defaultOpen: false,
                    description: "Diagnostics, logging, and low-level tuning.",
                    id: "advanced",
                    keys: advancedKeys,
                    tier: "advanced",
                    title: "Advanced & Diagnostics",
                },
                keys: advancedKeys,
            });
        }
        return sections;
    }, [allTopKeys, draft, isInstanceConfig, schemaProps]);

    if (
        ctx.node.header?.status === "error" ||
        (Input.isRecord(ctx.stateSnapshot) && ctx.stateSnapshot.status === "error")
    ) {
        const msg =
            (Input.isRecord(ctx.stateSnapshot) && typeof ctx.stateSnapshot.error === "string"
                ? ctx.stateSnapshot.error
                : ctx.stateError) ?? "Configuration failed to load.";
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

    if (ctx.stateSnapshot === undefined && Object.keys(draft).length === 0) {
        if (ctx.node.header?.kind === "collection") {
            const children = ctx.node.children.filter((c) => !c.path.endsWith("/events"));
            return (
                <div className="explorer-overview-stack">
                    {children.length > 0 ? (
                        <div className="explorer-cap-pills">
                            {children.map((child) => (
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
                    ) : (
                        <div className="explorer-banner warn">
                            <span>
                                No individual configuration entries are stored under{" "}
                                <code>{ctx.node.path}</code> yet.
                            </span>
                            {ctx.node.path === "/config/extensions" ? (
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
                const seg = path[i];
                const existing = cursor[seg];
                if (!Input.isRecord(existing)) {
                    cursor[seg] = {};
                }
                cursor = cursor[seg] as Record<string, JsonValue>;
            }
            cursor[path[path.length - 1]] = value;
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

    const handleSave = async () => {
        if (dirtyCount === 0 || hasJsonErrors) return;
        setSaving(true);
        setSaveError(undefined);
        setSaveNotice(undefined);
        try {
            await ctx.invoke(ctx.node.path, "update", patch);
            setSaveNotice(`Saved ${dirtyCount} changed field${dirtyCount === 1 ? "" : "s"}.`);
            await ctx.refresh();
        } catch (err) {
            setSaveError(err instanceof Error ? err.message : String(err));
        } finally {
            setSaving(false);
        }
    };

    const handleReset = () => {
        setDraft(cloneRecord(ctx.stateSnapshot));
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
            await ctx.invoke(ctx.node.path, "validate", dirtyCount > 0 ? patch : draft);
            setSaveNotice("Configuration is valid.");
        } catch (err) {
            setSaveError(err instanceof Error ? err.message : String(err));
        } finally {
            setSaving(false);
        }
    };

    const readOnly = !hasUpdateMethod || Boolean(ctx.disabled);

    const renderScalarControl = (
        name: string,
        fieldPath: readonly string[],
        val: JsonValue | undefined,
        prop: SchemaProp | undefined,
    ) => {
        const fieldKey = fieldPath.join(".");
        const kind = primaryType(prop, val);
        const enumVals = prop?.enum;
        const label = humanizeKey(name);
        const baseVal = getAtPath(base, fieldPath);
        const isDirty = JSON.stringify(baseVal) !== JSON.stringify(val);
        const dirtyClass = isDirty ? " is-dirty" : "";
        const hint = prop?.description ?? FIELD_HINTS[name];

        if (isComputedReadOnlyField(name, prop)) {
            return (
                <div className="explorer-config-field" key={fieldKey}>
                    <span className="explorer-config-label">
                        <span className="explorer-config-label-title">{label}</span>
                        {hint ? <span className="explorer-muted">{hint}</span> : null}
                    </span>
                    <div className="explorer-config-readonly-value">
                        <span className="explorer-mono">
                            {val === undefined || val === null ? "—" : String(val)}
                        </span>
                        <span className="explorer-tag neutral">Computed</span>
                    </div>
                </div>
            );
        }

        if (kind === "boolean") {
            return (
                <div className={`explorer-config-field${dirtyClass}`} key={fieldKey}>
                    <span className="explorer-config-label">
                        <span className="explorer-config-label-title">{label}</span>
                        {hint ? <span className="explorer-muted">{hint}</span> : null}
                    </span>
                    <label className="explorer-config-switch-row">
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

        if (kind === "array" && isStringArrayField(prop, val)) {
            const items = Array.isArray(val) ? val.map((v) => String(v)) : [];
            const wideClass = items.length > 0 || name === "remote" ? " wide" : "";
            return (
                <div className={`explorer-config-field${wideClass}${dirtyClass}`} key={fieldKey}>
                    <span className="explorer-config-label">
                        <span className="explorer-config-label-title">{label}</span>
                        {hint ? <span className="explorer-muted">{hint}</span> : null}
                    </span>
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

        if (isStringRecordField(name, prop, val)) {
            const record: Record<string, string> = {};
            if (Input.isRecord(val)) {
                for (const [rk, rv] of Object.entries(val)) {
                    if (rv !== undefined && rv !== null) record[rk] = String(rv);
                }
            }
            return (
                <div className={`explorer-config-field wide${dirtyClass}`} key={fieldKey}>
                    <span className="explorer-config-label">
                        <span className="explorer-config-label-title">{label}</span>
                        {hint ? <span className="explorer-muted">{hint}</span> : null}
                    </span>
                    <KeyValueFieldInput
                        disabled={readOnly}
                        onChange={(next) => setAtPath(fieldPath, next)}
                        values={record}
                    />
                </div>
            );
        }

        return (
            <label className={`explorer-config-field${dirtyClass}`} key={fieldKey}>
                <span className="explorer-config-label">
                    <span className="explorer-config-label-title">{label}</span>
                    {hint ? <span className="explorer-muted">{hint}</span> : null}
                </span>
                {enumVals && enumVals.length > 0 ? (
                    <select
                        className="explorer-compact-input"
                        disabled={readOnly}
                        onChange={(e) => setAtPath(fieldPath, e.target.value)}
                        value={val === undefined || val === null ? "" : String(val)}
                    >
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
                            if (e.target.value === "") setAtPath(fieldPath, null);
                            else if (Number.isFinite(n)) setAtPath(fieldPath, n);
                        }}
                        type="number"
                        value={typeof val === "number" ? String(val) : ""}
                    />
                ) : kind === "array" || kind === "object" ? (
                    <JsonFieldInput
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
                        onChange={(e) => setAtPath(fieldPath, e.target.value)}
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

    const renderNestedFields = (
        obj: Readonly<Record<string, JsonValue>>,
        props: Readonly<Record<string, SchemaProp>>,
        prefix: readonly string[],
        depth = 1,
    ) => {
        const fieldNames = Array.from(new Set([...Object.keys(obj), ...Object.keys(props)])).sort();
        const scalars: string[] = [];
        const groups: string[] = [];
        for (const name of fieldNames) {
            if (isNestedGroup(obj[name], props[name])) groups.push(name);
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
                    const subProps = props[name]?.properties ?? {};
                    const subPath = [...prefix, name];
                    const fieldCount = countNestedFields(subObj, props[name]);
                    if (depth >= 1) {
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
                                {renderNestedFields(subObj, subProps, subPath, depth + 1)}
                            </div>
                        );
                    }
                    return (
                        <details className="explorer-config-group" key={subPath.join(".")}>
                            <summary className="explorer-config-group-title">
                                <span className="explorer-config-summary-left">
                                    <ConfigChevron />
                                    <span>{humanizeKey(name)}</span>
                                </span>
                                <span className="explorer-config-group-meta">
                                    {fieldCount} setting{fieldCount === 1 ? "" : "s"}
                                </span>
                            </summary>
                            <div className="explorer-config-group-body">
                                {renderNestedFields(subObj, subProps, subPath, depth + 1)}
                            </div>
                        </details>
                    );
                })}
            </>
        );
    };

    const renderKeyList = (keys: readonly string[], inlineGroups: boolean) => {
        const scalars: string[] = [];
        const groups: string[] = [];
        for (const k of keys) {
            if (isNestedGroup(draft[k], schemaProps[k])) groups.push(k);
            else scalars.push(k);
        }
        return (
            <>
                {scalars.length > 0 ? (
                    <div className="explorer-config-grid">
                        {scalars.map((k) => renderScalarControl(k, [k], draft[k], schemaProps[k]))}
                    </div>
                ) : null}
                {groups.map((k) => {
                    const subObj = Input.isRecord(draft[k]) ? draft[k] : {};
                    const subProps = schemaProps[k]?.properties ?? {};
                    const fieldCount = countNestedFields(subObj, schemaProps[k]);
                    if (inlineGroups) {
                        return (
                            <div className="explorer-config-subblock" key={k}>
                                <div className="explorer-config-subhead">
                                    <span className="explorer-config-subhead-title">
                                        {humanizeKey(k)}
                                    </span>
                                    <span className="explorer-muted">
                                        {fieldCount} setting{fieldCount === 1 ? "" : "s"}
                                    </span>
                                </div>
                                {renderNestedFields(subObj, subProps, [k], 1)}
                            </div>
                        );
                    }
                    return (
                        <details className="explorer-config-group" key={k}>
                            <summary className="explorer-config-group-title">
                                <span className="explorer-config-summary-left">
                                    <ConfigChevron />
                                    <span>{humanizeKey(k)}</span>
                                </span>
                                <span className="explorer-config-group-meta">
                                    {fieldCount} setting{fieldCount === 1 ? "" : "s"}
                                </span>
                            </summary>
                            <div className="explorer-config-group-body">
                                {renderNestedFields(subObj, subProps, [k], 1)}
                            </div>
                        </details>
                    );
                })}
            </>
        );
    };

    return (
        <div className="explorer-overview-stack">
            {isInstanceConfig ? (
                <div className="explorer-summary-strip">
                    <div className="explorer-summary-item">
                        <span className="explorer-summary-label">Instance</span>
                        <span className="explorer-summary-value explorer-mono">
                            {typeof draft.name === "string" ? draft.name : ctx.node.name}
                        </span>
                    </div>
                    <div className="explorer-summary-item">
                        <span className="explorer-summary-label">Provider</span>
                        <span className="explorer-summary-value">{provider ?? "local"}</span>
                    </div>
                    <div className="explorer-summary-item">
                        <span className="explorer-summary-label">Status</span>
                        <span
                            className={`explorer-tag ${draft.enabled === false ? "warn" : "allow"}`}
                        >
                            {draft.enabled === false ? "disabled" : "enabled"}
                        </span>
                    </div>
                    {typeof draft.createdAt === "string" ? (
                        <div className="explorer-summary-item">
                            <span className="explorer-summary-label">Created</span>
                            <span className="explorer-summary-value">{draft.createdAt}</span>
                        </div>
                    ) : null}
                </div>
            ) : null}
            <div className="explorer-config-bar sticky">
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
            {categorizedSections.length > 1 ? (
                <div className="explorer-config-jump-bar" aria-label="Config sections">
                    {categorizedSections.map(({ def }) => (
                        <button
                            className="explorer-tonal-btn sm"
                            key={def.id}
                            onClick={() => {
                                if (def.tier !== "primary") {
                                    setOpenedSections((prev) => new Set(prev).add(def.id));
                                }
                                const el = document.getElementById(`cfg-sec-${def.id}`);
                                el?.scrollIntoView({ behavior: "smooth", block: "start" });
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
                                <div className="explorer-config-card">
                                    {renderKeyList(keys, false)}
                                </div>
                            </section>
                        );
                    }
                    const isOpen = def.defaultOpen || openedSections.has(def.id);
                    return (
                        <details
                            className={`explorer-config-tier ${def.tier}`}
                            id={`cfg-sec-${def.id}`}
                            key={def.id}
                            onToggle={(e) => {
                                const open = (e.currentTarget as HTMLDetailsElement).open;
                                setOpenedSections((prev) => {
                                    const next = new Set(prev);
                                    if (open) next.add(def.id);
                                    else next.delete(def.id);
                                    return next;
                                });
                            }}
                            open={isOpen}
                        >
                            <summary className="explorer-config-tier-summary">
                                <span className="explorer-config-summary-left">
                                    <ConfigChevron />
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
                            <div className="explorer-config-card">{renderKeyList(keys, false)}</div>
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

    const commitItem = (raw: string) => {
        const parts = raw
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean);
        if (parts.length === 0) return;
        const next = [...values];
        for (const p of parts) {
            if (!next.includes(p)) next.push(p);
        }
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
                            commitItem(draftItem);
                        }
                    }}
                    placeholder={placeholder}
                    type="text"
                    value={draftItem}
                />
                <button
                    className="explorer-tonal-btn"
                    disabled={disabled || !draftItem.trim()}
                    onClick={() => commitItem(draftItem)}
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

    return (
        <div className="explorer-chip-editor">
            {entries.length > 0 ? (
                <div className="explorer-chip-list">
                    {entries.map(([k, v]) => (
                        <span className="explorer-chip" key={k}>
                            <span className="explorer-mono">
                                {k}={v}
                            </span>
                            {!disabled ? (
                                <button
                                    aria-label={`Remove ${k}`}
                                    className="explorer-chip-remove"
                                    onClick={() => {
                                        const next = { ...values };
                                        delete next[k];
                                        onChange(next);
                                    }}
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
                    onChange={(e) => setNewKey(e.target.value)}
                    onKeyDown={(e) => {
                        if (e.key === "Enter") {
                            e.preventDefault();
                            addPair();
                        }
                    }}
                    placeholder="KEY"
                    type="text"
                    value={newKey}
                />
                <input
                    className="explorer-compact-input"
                    disabled={disabled}
                    onChange={(e) => setNewVal(e.target.value)}
                    onKeyDown={(e) => {
                        if (e.key === "Enter") {
                            e.preventDefault();
                            addPair();
                        }
                    }}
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
    disabled,
    error,
    onChange,
    onError,
    value,
}: {
    disabled: boolean;
    error?: string;
    onChange(val: JsonValue): void;
    onError(err?: string): void;
    value: JsonValue | undefined;
}) {
    const [text, setText] = useState(() => JSON.stringify(value ?? null, null, 2));
    useEffect(() => {
        setText(JSON.stringify(value ?? null, null, 2));
    }, [value]);

    return (
        <div className="explorer-json-field">
            <textarea
                className="explorer-try-textarea"
                disabled={disabled}
                onChange={(e) => {
                    const next = e.target.value;
                    setText(next);
                    try {
                        const parsed = JSON.parse(next) as JsonValue;
                        onChange(parsed);
                    } catch (err) {
                        onError(err instanceof Error ? err.message : "Invalid JSON");
                    }
                }}
                rows={Math.min(6, Math.max(2, text.split("\n").length))}
                spellCheck={false}
                value={text}
            />
            {error ? <span className="explorer-field-err">{error}</span> : null}
        </div>
    );
}
function isStringRecordField(name: string, prop?: SchemaProp, sample?: JsonValue): boolean {
    if (name === "env") return true;
    if (Input.isRecord(sample) && !prop?.properties) {
        return Object.values(sample).every((v) => typeof v === "string");
    }
    return false;
}

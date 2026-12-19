import { useEffect, useMemo, useState } from "react";
import { Input, type JsonValue } from "@portable-devshell/shared";

import type { ExplorerNodeContext } from "./Registry.js";

interface SchemaProp {
    readonly description?: string;
    readonly enum?: readonly JsonValue[];
    readonly properties?: Readonly<Record<string, SchemaProp>>;
    readonly type?: string | readonly string[];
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

export function ConfigEditorView({ ctx }: { ctx: ExplorerNodeContext }) {
    const [schemaProps, setSchemaProps] = useState<Readonly<Record<string, SchemaProp>>>({});
    const [draft, setDraft] = useState<Record<string, JsonValue>>(() =>
        cloneRecord(ctx.stateSnapshot),
    );
    const [jsonErrors, setJsonErrors] = useState<Readonly<Record<string, string>>>({});
    const [saving, setSaving] = useState(false);
    const [saveError, setSaveError] = useState<string | undefined>(undefined);
    const [saveNotice, setSaveNotice] = useState<string | undefined>(undefined);

    const hasSchemaMethod = Boolean(
        ctx.detail?.methods.some((m) => m.name === "schema" && m.allowed),
    );
    const hasUpdateMethod = Boolean(
        ctx.detail?.methods.some((m) => m.name === "update" && m.allowed),
    );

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
                    Fix the underlying TOML file or use the Methods tab to apply a valid update.
                </p>
            </div>
        );
    }

    if (
        ctx.node.header?.kind === "collection" ||
        (!hasUpdateMethod && ctx.node.children.length > 0)
    ) {
        return (
            <div className="explorer-overview-stack">
                <table className="explorer-table">
                    <thead>
                        <tr>
                            <th>Name</th>
                            <th>Definition</th>
                            <th>Status</th>
                        </tr>
                    </thead>
                    <tbody>
                        {ctx.node.children.map((child) => (
                            <tr key={child.path}>
                                <td>
                                    <button
                                        className="explorer-link-btn"
                                        onClick={() => ctx.navigate(child.path)}
                                        type="button"
                                    >
                                        {child.name}
                                    </button>
                                </td>
                                <td className="explorer-mono explorer-muted">
                                    {child.header?.definitionId ?? "folder"}
                                </td>
                                <td>
                                    <span
                                        className={`explorer-tag ${child.header?.status === "error" ? "deny" : "neutral"}`}
                                    >
                                        {child.header?.status ?? "active"}
                                    </span>
                                </td>
                            </tr>
                        ))}
                    </tbody>
                </table>
            </div>
        );
    }

    const keys = Array.from(new Set([...Object.keys(draft), ...Object.keys(schemaProps)])).sort();

    const setAtPath = (path: readonly string[], value: JsonValue) => {
        setSaveNotice(undefined);
        setDraft((prev) => {
            const root = { ...prev };
            let cur: Record<string, JsonValue> = root;
            for (let i = 0; i < path.length - 1; i++) {
                const seg = path[i]!;
                const next = Input.isRecord(cur[seg]) ? { ...cur[seg] } : {};
                cur[seg] = next;
                cur = next;
            }
            cur[path[path.length - 1]!] = value;
            return root;
        });
    };

    const setFieldJsonError = (fieldKey: string, err?: string) => {
        setJsonErrors((prev) => {
            const next = { ...prev };
            if (err) next[fieldKey] = err;
            else delete next[fieldKey];
            return next;
        });
    };

    const onSave = async () => {
        if (!hasUpdateMethod || dirtyCount === 0 || hasJsonErrors) return;
        setSaving(true);
        setSaveError(undefined);
        setSaveNotice(undefined);
        try {
            await ctx.invoke(ctx.node.path, "update", patch);
            setSaveNotice(`Saved ${dirtyCount} change(s).`);
            await ctx.refresh();
        } catch (err) {
            setSaveError(err instanceof Error ? err.message : String(err));
        } finally {
            setSaving(false);
        }
    };

    const renderFields = (
        obj: Readonly<Record<string, JsonValue>>,
        props: Readonly<Record<string, SchemaProp>>,
        prefix: readonly string[],
    ) => {
        const fieldNames = Array.from(new Set([...Object.keys(obj), ...Object.keys(props)])).sort();
        const scalars: string[] = [];
        const groups: string[] = [];
        for (const name of fieldNames) {
            const val = obj[name];
            const prop = props[name];
            const kind = primaryType(prop, val);
            if (
                kind === "object" &&
                ((prop?.properties && Object.keys(prop.properties).length > 0) ||
                    (Input.isRecord(val) && Object.keys(val).length > 0))
            ) {
                groups.push(name);
            } else {
                scalars.push(name);
            }
        }

        return (
            <>
                {scalars.length > 0 ? (
                    <div className="explorer-config-grid">
                        {scalars.map((name) => {
                            const fieldPath = [...prefix, name];
                            const fieldKey = fieldPath.join(".");
                            const val = obj[name];
                            const prop = props[name];
                            const kind = primaryType(prop, val);
                            const readOnly = !hasUpdateMethod || Boolean(ctx.disabled);
                            const enumVals = prop?.enum;

                            return (
                                <label className="explorer-config-field" key={fieldKey}>
                                    <span className="explorer-config-label">
                                        <span className="explorer-mono">{name}</span>
                                        {prop?.description ? (
                                            <span className="explorer-muted">
                                                {prop.description}
                                            </span>
                                        ) : null}
                                    </span>
                                    {kind === "boolean" ? (
                                        <input
                                            checked={Boolean(val)}
                                            disabled={readOnly}
                                            onChange={(e) => setAtPath(fieldPath, e.target.checked)}
                                            type="checkbox"
                                        />
                                    ) : enumVals && enumVals.length > 0 ? (
                                        <select
                                            className="explorer-compact-input"
                                            disabled={readOnly}
                                            onChange={(e) => setAtPath(fieldPath, e.target.value)}
                                            value={
                                                val === undefined || val === null ? "" : String(val)
                                            }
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
                                                if (e.target.value === "")
                                                    setAtPath(fieldPath, null);
                                                else if (Number.isFinite(n))
                                                    setAtPath(fieldPath, n);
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
                                            type="text"
                                            value={
                                                val === undefined || val === null ? "" : String(val)
                                            }
                                        />
                                    )}
                                </label>
                            );
                        })}
                    </div>
                ) : null}
                {groups.map((name) => {
                    const fieldPath = [...prefix, name];
                    const fieldKey = fieldPath.join(".");
                    const subVal = Input.isRecord(obj[name]) ? obj[name] : {};
                    const subProps = props[name]?.properties ?? {};
                    return (
                        <details className="explorer-config-group" key={fieldKey} open>
                            <summary className="explorer-config-group-title explorer-mono">
                                {name}
                            </summary>
                            <div className="explorer-config-group-body">
                                {renderFields(subVal, subProps, fieldPath)}
                            </div>
                        </details>
                    );
                })}
            </>
        );
    };

    return (
        <div className="explorer-overview-stack">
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
            {hasUpdateMethod ? (
                <div className="explorer-config-bar">
                    <span className="explorer-muted">
                        {dirtyCount > 0
                            ? `${dirtyCount} unsaved change(s)`
                            : "All fields synced with current configuration"}
                    </span>
                    <div className="explorer-inline-form">
                        {dirtyCount > 0 ? (
                            <button
                                className="explorer-tonal-btn sm"
                                disabled={saving}
                                onClick={() => {
                                    setDraft(cloneRecord(ctx.stateSnapshot));
                                    setJsonErrors({});
                                    setSaveError(undefined);
                                }}
                                type="button"
                            >
                                Reset
                            </button>
                        ) : null}
                        <button
                            className="explorer-exec-btn"
                            disabled={saving || dirtyCount === 0 || hasJsonErrors || ctx.disabled}
                            onClick={() => void onSave()}
                            type="button"
                        >
                            {saving ? "Saving…" : "Save Changes"}
                        </button>
                    </div>
                </div>
            ) : null}
            {keys.length === 0 ? (
                <p className="explorer-empty-hint">No editable configuration fields available.</p>
            ) : (
                <div className="explorer-config-form">{renderFields(draft, schemaProps, [])}</div>
            )}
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
    onError(msg: string): void;
    value: JsonValue | undefined;
}) {
    const [text, setText] = useState(() => JSON.stringify(value ?? [], null, 2));

    useEffect(() => {
        setText(JSON.stringify(value ?? [], null, 2));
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
                        onChange(JSON.parse(next) as JsonValue);
                    } catch (err) {
                        onError(err instanceof Error ? err.message : "Invalid JSON");
                    }
                }}
                rows={2}
                value={text}
            />
            {error ? <span className="explorer-field-err">{error}</span> : null}
        </div>
    );
}

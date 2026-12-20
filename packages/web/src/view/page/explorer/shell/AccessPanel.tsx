import { useEffect, useRef, useState } from "react";
import type { AuthExplainResult, ObjectMethodSummary } from "@portable-devshell/shared";

import type { ExplorerSpaceOption } from "../model/Tree.js";

function traceOutcome(step: string): "deny" | "pass" | "skip" {
    const lower = step.toLowerCase();
    if (lower.includes("deny") || lower.includes("block") || lower.includes("reject"))
        return "deny";
    if (lower.includes("skip")) return "skip";
    return "pass";
}

function compactSubjectId(subjectId: string): string {
    if (subjectId.length <= 24) return subjectId;
    const colon = subjectId.indexOf(":");
    if (colon > 0 && colon < 12) {
        const prefix = subjectId.slice(0, colon + 1);
        const rest = subjectId.slice(colon + 1);
        if (rest.length > 16) return `${prefix}${rest.slice(0, 8)}…${rest.slice(-6)}`;
    }
    return `${subjectId.slice(0, 12)}…${subjectId.slice(-6)}`;
}

export function AccessPanel({
    activeSpace,
    allowPathEdit = false,
    availablePaths,
    defaultMethod,
    methods,
    onExplain,
    path,
    spaces,
}: {
    activeSpace: ExplorerSpaceOption;
    allowPathEdit?: boolean;
    availablePaths?: readonly string[];
    defaultMethod?: string;
    methods: readonly ObjectMethodSummary[];
    onExplain(path: string, method: string, as?: string): Promise<AuthExplainResult>;
    path: string;
    spaces: readonly ExplorerSpaceOption[];
}) {
    const [targetPath, setTargetPath] = useState(
        allowPathEdit ? (availablePaths?.[0] ?? path) : path,
    );
    const [method, setMethod] = useState(defaultMethod ?? methods[0]?.name ?? "get");
    const [asSpace, setAsSpace] = useState(activeSpace.as ?? "");
    const [loading, setLoading] = useState(false);
    const [result, setResult] = useState<AuthExplainResult | undefined>(undefined);
    const [error, setError] = useState<string | undefined>(undefined);
    const methodsRef = useRef(methods);
    methodsRef.current = methods;
    const availablePathsRef = useRef(availablePaths);
    availablePathsRef.current = availablePaths;

    useEffect(() => {
        setTargetPath(allowPathEdit ? (availablePathsRef.current?.[0] ?? path) : path);
        setMethod(
            defaultMethod ?? (allowPathEdit ? "get" : (methodsRef.current[0]?.name ?? "get")),
        );
        setAsSpace(activeSpace.as ?? "");
        setResult(undefined);
        setError(undefined);
    }, [activeSpace.as, allowPathEdit, defaultMethod, path]);

    useEffect(() => {
        if (!allowPathEdit) return;
        const first = availablePaths?.[0];
        if (!first) return;
        setTargetPath((prev) => (prev.trim().length === 0 ? first : prev));
    }, [allowPathEdit, availablePaths]);

    const run = async () => {
        const effectivePath = allowPathEdit ? targetPath.trim() : path;
        if (!effectivePath || !method.trim()) return;
        setLoading(true);
        setError(undefined);
        try {
            setResult(await onExplain(effectivePath, method.trim(), asSpace || undefined));
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            setLoading(false);
        }
    };

    const datalistId = allowPathEdit ? "explorer-access-paths" : undefined;

    return (
        <div className="explorer-access">
            <p className="explorer-muted explorer-access-hint">
                {allowPathEdit ? (
                    "Test whether a space is authorized to call a method on any object path."
                ) : (
                    <>
                        Simulate authorization for <code className="explorer-mono">{path}</code>{" "}
                        from root, instance, or context perspectives.
                    </>
                )}
            </p>
            <div className="explorer-access-form">
                {allowPathEdit ? (
                    <label className="form-field">
                        <span>Target Path</span>
                        <input
                            list={datalistId}
                            onChange={(e) => setTargetPath(e.target.value)}
                            placeholder="/instances/local/bash"
                            type="text"
                            value={targetPath}
                        />
                        {availablePaths && availablePaths.length > 0 ? (
                            <datalist id={datalistId}>
                                {availablePaths.map((p) => (
                                    <option key={p} value={p} />
                                ))}
                            </datalist>
                        ) : null}
                    </label>
                ) : null}
                <label className="form-field">
                    <span>Method</span>
                    {!allowPathEdit && methods.length > 0 ? (
                        <select onChange={(e) => setMethod(e.target.value)} value={method}>
                            {methods.map((m) => (
                                <option key={m.name} value={m.name}>
                                    {m.name}
                                </option>
                            ))}
                        </select>
                    ) : (
                        <input
                            onChange={(e) => setMethod(e.target.value)}
                            placeholder="get / list / run"
                            type="text"
                            value={method}
                        />
                    )}
                </label>
                <label className="form-field">
                    <span>As Space</span>
                    <select onChange={(e) => setAsSpace(e.target.value)} value={asSpace}>
                        {spaces.map((s) => (
                            <option key={s.id} value={s.as ?? ""}>
                                {s.label}
                            </option>
                        ))}
                    </select>
                </label>
                <button
                    className="explorer-exec-btn"
                    disabled={loading || (allowPathEdit && !targetPath.trim()) || !method.trim()}
                    onClick={() => void run()}
                    type="button"
                >
                    {loading ? "Checking…" : "Explain"}
                </button>
            </div>
            {error ? (
                <div className="explorer-banner deny" role="alert">
                    {error}
                </div>
            ) : null}
            {result ? (
                <div className="explorer-explain-card">
                    <div className={`explorer-banner ${result.allowed ? "allow" : "deny"}`}>
                        <strong>{result.allowed ? "ALLOWED" : "DENIED"}</strong>
                        <span className="explorer-tag neutral">{result.layer}</span>
                        {result.code ? <code className="explorer-mono">{result.code}</code> : null}
                        <p className="explorer-banner-reason">{result.reason}</p>
                    </div>
                    <table className="explorer-table">
                        <tbody>
                            <tr>
                                <td className="explorer-table-key">Effective Space</td>
                                <td className="explorer-mono">
                                    {result.effectiveSpace.kind === "context"
                                        ? `ctx:${result.effectiveSpace.ctxId}`
                                        : "root"}
                                </td>
                            </tr>
                            <tr>
                                <td className="explorer-table-key">Actor</td>
                                <td>
                                    {result.actor.kind}
                                    {result.actor.subjectId ? (
                                        <>
                                            {" "}
                                            <code
                                                className="explorer-mono explorer-muted"
                                                title={result.actor.subjectId}
                                            >
                                                ({compactSubjectId(result.actor.subjectId)})
                                            </code>
                                        </>
                                    ) : null}
                                </td>
                            </tr>
                            {result.targetUuid ? (
                                <tr>
                                    <td className="explorer-table-key">Target UUID</td>
                                    <td className="explorer-mono">{result.targetUuid}</td>
                                </tr>
                            ) : null}
                        </tbody>
                    </table>
                    {result.trace && result.trace.length > 0 ? (
                        <div className="explorer-trace">
                            {result.trace.map((step, idx) => (
                                <span
                                    className={`explorer-trace-step ${traceOutcome(step)}`}
                                    key={`${idx}:${step}`}
                                >
                                    <span className="explorer-trace-dot" />
                                    <span className="explorer-trace-layer">{step}</span>
                                </span>
                            ))}
                        </div>
                    ) : null}
                </div>
            ) : null}
        </div>
    );
}

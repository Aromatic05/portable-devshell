import { useEffect, useRef, useState } from "react";
import type { AuthExplainResult, ObjectMethodSummary } from "@portable-devshell/shared";

import type { ExplorerSpaceOption } from "../model/Tree.js";
import { ActionBtn, Banner, Datalist, Tag, useAsyncAction } from "./Primitives.js";

const traceOutcome = (step: string) =>
    /deny|block|reject/iu.test(step) ? "deny" : /skip/iu.test(step) ? "skip" : "pass";

function compactSubjectId(id: string): string {
    if (id.length <= 24) return id;
    const colon = id.indexOf(":");
    if (colon > 0 && colon < 12 && id.length - colon - 1 > 16) {
        return `${id.slice(0, colon + 1)}${id.slice(colon + 1, colon + 9)}…${id.slice(-6)}`;
    }
    return `${id.slice(0, 12)}…${id.slice(-6)}`;
}

export function AccessPanel(p: {
    activeSpace: ExplorerSpaceOption;
    allowPathEdit?: boolean;
    availablePaths?: readonly string[];
    defaultMethod?: string;
    methods: readonly ObjectMethodSummary[];
    onExplain(path: string, method: string, as?: string): Promise<AuthExplainResult>;
    path: string;
    spaces: readonly ExplorerSpaceOption[];
}) {
    const allowPathEdit = p.allowPathEdit ?? false;
    const [targetPath, setTargetPath] = useState(
        allowPathEdit ? (p.availablePaths?.[0] ?? p.path) : p.path,
    );
    const [method, setMethod] = useState(p.defaultMethod ?? p.methods[0]?.name ?? "get");
    const [asSpace, setAsSpace] = useState(p.activeSpace.as ?? "");
    const [result, setResult] = useState<AuthExplainResult>();
    const action = useAsyncAction();
    const methodsRef = useRef(p.methods);
    methodsRef.current = p.methods;
    const pathsRef = useRef(p.availablePaths);
    pathsRef.current = p.availablePaths;

    useEffect(() => {
        setTargetPath(allowPathEdit ? (pathsRef.current?.[0] ?? p.path) : p.path);
        setMethod(
            p.defaultMethod ?? (allowPathEdit ? "get" : (methodsRef.current[0]?.name ?? "get")),
        );
        setAsSpace(p.activeSpace.as ?? "");
        setResult(undefined);
        action.setError(undefined);
    }, [p.activeSpace.as, allowPathEdit, p.defaultMethod, p.path]);

    useEffect(() => {
        const first = p.availablePaths?.[0];
        if (allowPathEdit && first)
            setTargetPath((prev) => (prev.trim().length === 0 ? first : prev));
    }, [allowPathEdit, p.availablePaths]);

    const run = () => {
        const effectivePath = allowPathEdit ? targetPath.trim() : p.path;
        if (!effectivePath || !method.trim()) return;
        void action.run("explain", async () =>
            setResult(await p.onExplain(effectivePath, method.trim(), asSpace || undefined)),
        );
    };
    const datalistId = allowPathEdit ? "explorer-access-paths" : undefined;

    return (
        <div className="explorer-access">
            <p className="explorer-muted explorer-access-hint">
                {allowPathEdit ? (
                    "Test whether a space is authorized to call a method on any object path."
                ) : (
                    <>
                        Simulate authorization for <code className="explorer-mono">{p.path}</code>{" "}
                        from root, instance, or context perspectives.
                    </>
                )}
            </p>
            <div className="explorer-access-form">
                {allowPathEdit && (
                    <label className="form-field">
                        <span>Target Path</span>
                        <input
                            list={datalistId}
                            onChange={(e) => setTargetPath(e.target.value)}
                            placeholder="/instances/local/bash"
                            type="text"
                            value={targetPath}
                        />
                        {p.availablePaths && p.availablePaths.length > 0 && datalistId && (
                            <Datalist id={datalistId} items={p.availablePaths} />
                        )}
                    </label>
                )}
                <label className="form-field">
                    <span>Method</span>
                    {!allowPathEdit && p.methods.length > 0 ? (
                        <select onChange={(e) => setMethod(e.target.value)} value={method}>
                            {p.methods.map((m) => (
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
                        {p.spaces.map((s) => (
                            <option key={s.id} value={s.as ?? ""}>
                                {s.label}
                            </option>
                        ))}
                    </select>
                </label>
                <ActionBtn
                    busy={action.busy}
                    busyLabel="Checking…"
                    disabled={(allowPathEdit && !targetPath.trim()) || !method.trim()}
                    label="Explain"
                    onClick={run}
                    variant="exec"
                />
            </div>
            {action.error && <Banner tone="deny">{action.error}</Banner>}
            {result && (
                <div className="explorer-explain-card">
                    <div className={`explorer-banner ${result.allowed ? "allow" : "deny"}`}>
                        <strong>{result.allowed ? "ALLOWED" : "DENIED"}</strong>
                        <Tag>{result.layer}</Tag>
                        {result.code && <code className="explorer-mono">{result.code}</code>}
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
                                    {result.actor.subjectId && (
                                        <>
                                            {" "}
                                            <code
                                                className="explorer-mono explorer-muted"
                                                title={result.actor.subjectId}
                                            >
                                                ({compactSubjectId(result.actor.subjectId)})
                                            </code>
                                        </>
                                    )}
                                </td>
                            </tr>
                            {result.targetUuid && (
                                <tr>
                                    <td className="explorer-table-key">Target UUID</td>
                                    <td className="explorer-mono">{result.targetUuid}</td>
                                </tr>
                            )}
                        </tbody>
                    </table>
                    {result.trace && result.trace.length > 0 && (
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
                    )}
                </div>
            )}
        </div>
    );
}

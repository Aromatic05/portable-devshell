import { useCallback, useEffect, useRef, useState } from "react";

import type { WebPageAction, WebPageDescriptor, WebPageSnapshot } from "@portable-devshell/shared";

import { useWebDomains } from "../../app/domain/Context.js";
import { ConfirmationDialog } from "../component/Confirm.js";

interface PendingAction {
    action: WebPageAction;
    rowId: string;
    rowLabel: string;
}

export function ExtensionPage({
    descriptor,
    disabled = false,
}: {
    descriptor?: WebPageDescriptor;
    disabled?: boolean;
}) {
    const domains = useWebDomains();
    const extension = domains.extension;
    const [snapshot, setSnapshot] = useState<WebPageSnapshot>();
    const [error, setError] = useState<string>();
    const [loading, setLoading] = useState(false);
    const [busy, setBusy] = useState<string>();
    const [pending, setPending] = useState<PendingAction>();

    const generation = useRef(0);

    const refresh = useCallback(async () => {
        const pageId = descriptor?.id;
        if (pageId === undefined) return;
        const requestGeneration = ++generation.current;
        setLoading(true);
        setError(undefined);
        try {
            const value = await extension.readWebPage(pageId);
            if (generation.current === requestGeneration) setSnapshot(value);
        } catch (failure) {
            if (generation.current === requestGeneration) setError(message(failure));
        } finally {
            if (generation.current === requestGeneration) setLoading(false);
        }
    }, [descriptor?.id, extension]);

    useEffect(() => {
        setBusy(undefined);
        setPending(undefined);
        setSnapshot(undefined);
        setLoading(false);
        void refresh();
        return () => {
            generation.current += 1;
        };
    }, [refresh]);

    if (descriptor === undefined) {
        return (
            <section className="extension-page">
                <h1>Extension page unavailable</h1>
            </section>
        );
    }

    async function invoke(action: WebPageAction, rowId: string): Promise<void> {
        if (disabled || loading || busy !== undefined) return;
        const operation = `${rowId}:${action.id}`;
        setBusy(operation);
        setError(undefined);
        const requestGeneration = ++generation.current;
        try {
            const next = await extension.webAction(descriptor!.id, action.id, rowId);
            if (generation.current !== requestGeneration) return;
            setSnapshot(next);
            setPending(undefined);
        } catch (failure) {
            if (generation.current === requestGeneration) setError(message(failure));
        } finally {
            if (generation.current === requestGeneration) setBusy(undefined);
        }
    }

    return (
        <section className="extension-page">
            <div className="instances-heading">
                <h1>{descriptor.title}</h1>
                <button
                    disabled={disabled || loading || busy !== undefined || pending !== undefined}
                    onClick={() => void refresh()}
                    type="button"
                >
                    {loading ? "Refreshing…" : "Refresh"}
                </button>
            </div>
            {error === undefined ? null : (
                <p className="error" role="alert">
                    {error}
                </p>
            )}
            {snapshot === undefined && error === undefined ? (
                <p className="hint">Loading…</p>
            ) : null}
            {snapshot !== undefined && snapshot.tables.length === 0 ? (
                <p className="empty">No data reported by this extension yet.</p>
            ) : null}
            {snapshot?.tables.map((table) => {
                const hasActions = table.rows.some((row) => (row.actions?.length ?? 0) > 0);
                return (
                    <section className="extension-table" key={table.id}>
                        {table.title === undefined ? null : <h2>{table.title}</h2>}
                        {table.rows.length === 0 ? (
                            <p className="empty">No items.</p>
                        ) : (
                            <div className="extension-table-scroll">
                                <table>
                                    <thead>
                                        <tr>
                                            {table.columns.map((column) => (
                                                <th key={column.id}>{column.label}</th>
                                            ))}
                                            {hasActions ? <th>Actions</th> : null}
                                        </tr>
                                    </thead>
                                    <tbody>
                                        {table.rows.map((row) => (
                                            <tr key={row.id}>
                                                {table.columns.map((column) => {
                                                    const cell = row.cells[column.id];
                                                    return (
                                                        <td
                                                            className={
                                                                cell?.tone === undefined
                                                                    ? undefined
                                                                    : `tone-${cell.tone}`
                                                            }
                                                            key={column.id}
                                                        >
                                                            {cell === undefined ? (
                                                                "—"
                                                            ) : cell.href === undefined ? (
                                                                cell.text
                                                            ) : (
                                                                <a
                                                                    href={cell.href}
                                                                    rel="noreferrer"
                                                                    target="_blank"
                                                                >
                                                                    {cell.text}
                                                                </a>
                                                            )}
                                                        </td>
                                                    );
                                                })}
                                                {hasActions ? (
                                                    <td>
                                                        <div className="actions">
                                                            {(row.actions ?? []).map((action) => {
                                                                const operation = `${row.id}:${action.id}`;
                                                                return (
                                                                    <button
                                                                        className={
                                                                            action.tone === "danger"
                                                                                ? "danger"
                                                                                : undefined
                                                                        }
                                                                        disabled={
                                                                            disabled ||
                                                                            loading ||
                                                                            busy !== undefined
                                                                        }
                                                                        key={action.id}
                                                                        onClick={() => {
                                                                            if (
                                                                                action.tone ===
                                                                                "danger"
                                                                            ) {
                                                                                const firstLabel =
                                                                                    table.columns
                                                                                        .map(
                                                                                            (col) =>
                                                                                                row.cells[
                                                                                                    col
                                                                                                        .id
                                                                                                ]?.text?.trim(),
                                                                                        )
                                                                                        .find(
                                                                                            (
                                                                                                text,
                                                                                            ): text is string =>
                                                                                                Boolean(
                                                                                                    text,
                                                                                                ),
                                                                                        );
                                                                                setPending({
                                                                                    action,
                                                                                    rowId: row.id,
                                                                                    rowLabel:
                                                                                        firstLabel ??
                                                                                        row.id,
                                                                                });
                                                                            } else
                                                                                void invoke(
                                                                                    action,
                                                                                    row.id,
                                                                                );
                                                                        }}
                                                                    >
                                                                        {busy === operation
                                                                            ? `${action.label}…`
                                                                            : action.label}
                                                                    </button>
                                                                );
                                                            })}
                                                        </div>
                                                    </td>
                                                ) : null}
                                            </tr>
                                        ))}
                                    </tbody>
                                </table>
                            </div>
                        )}
                    </section>
                );
            })}
            {pending === undefined ? null : (
                <ConfirmationDialog
                    actionLabel={pending.action.label}
                    busy={busy !== undefined}
                    description={`${pending.action.label} "${pending.rowLabel}"?`}
                    disabled={disabled || loading}
                    error={error}
                    onCancel={() => setPending(undefined)}
                    onConfirm={() => void invoke(pending.action, pending.rowId)}
                    variant="destructive"
                />
            )}
        </section>
    );
}

function message(value: unknown): string {
    return value instanceof Error ? value.message : String(value);
}

import { useCallback, useEffect, useState } from "react";

import {
    errorMessage,
    type ContextSecretRecord,
} from "@portable-devshell/shared";

import {
    useDomainSnapshot,
    useWebDomains,
} from "../../../../app/domain/Context.js";

function bytesToBase64(bytes: Uint8Array): string {
    let binary = "";
    const chunkSize = 0x8000;
    for (let offset = 0; offset < bytes.length; offset += chunkSize) {
        binary += String.fromCharCode(
            ...bytes.subarray(offset, offset + chunkSize),
        );
    }
    return btoa(binary);
}

export function ContextSecrets({
    ctxId,
    disabled = false,
}: {
    ctxId: string;
    disabled?: boolean;
}) {
    const domains = useWebDomains();
    const server = useDomainSnapshot(domains.server);
    const [secrets, setSecrets] = useState<readonly ContextSecretRecord[]>([]);
    const [loading, setLoading] = useState(false);
    const [busy, setBusy] = useState(false);
    const [expanded, setExpanded] = useState(false);
    const [key, setKey] = useState("");
    const [mode, setMode] = useState<"text" | "file">("text");
    const [value, setValue] = useState("");
    const [file, setFile] = useState<File | undefined>();
    const [once, setOnce] = useState(false);
    const [ttlSec, setTtlSec] = useState("");
    const [feedback, setFeedback] = useState<string>();
    const [failure, setFailure] = useState<string>();

    const online = server.status === "online";
    const secretTransport = domains.secretTransport as
        | typeof domains.secretTransport
        | undefined;

    const refresh = useCallback(async () => {
        if (!online || secretTransport === undefined) return;
        setLoading(true);
        setFailure(undefined);
        try {
            const list = await secretTransport.list(ctxId);
            setSecrets(list);
        } catch (error) {
            setFailure(errorMessage(error));
        } finally {
            setLoading(false);
        }
    }, [ctxId, online, secretTransport]);

    useEffect(() => {
        setSecrets([]);
        setFeedback(undefined);
        setFailure(undefined);
        void refresh();
    }, [refresh]);

    async function handleSubmit(event: React.FormEvent<HTMLFormElement>): Promise<void> {
        event.preventDefault();
        if (secretTransport === undefined) return;
        const trimmedKey = key.trim();
        if (trimmedKey.length === 0) {
            setFailure("Secret key is required.");
            return;
        }
        let bytes: Uint8Array;
        if (mode === "file") {
            if (file === undefined) {
                setFailure("Select a file to upload.");
                return;
            }
            bytes = new Uint8Array(await file.arrayBuffer());
        } else {
            if (value.length === 0) {
                setFailure("Secret value is required.");
                return;
            }
            bytes = new TextEncoder().encode(value);
        }

        let parsedTtl: number | undefined;
        if (ttlSec.trim().length > 0) {
            const n = Number(ttlSec.trim());
            if (!Number.isFinite(n) || n <= 0) {
                setFailure("TTL must be a positive number of seconds.");
                return;
            }
            parsedTtl = n;
        }

        setBusy(true);
        setFailure(undefined);
        setFeedback(undefined);
        try {
            const bytesBase64 = bytesToBase64(bytes);
            bytes.fill(0);
            await secretTransport.set({
                bytesBase64,
                ctxId,
                key: trimmedKey,
                once,
                source: "webui",
                ...(parsedTtl === undefined ? {} : { ttlSec: parsedTtl }),
            });
            setKey("");
            setValue("");
            setFile(undefined);
            setOnce(false);
            setTtlSec("");
            setFeedback(`Stored secret ${trimmedKey} in current Context memory.`);
            await refresh();
        } catch (error) {
            setFailure(errorMessage(error));
        } finally {
            setBusy(false);
        }
    }

    async function handleDelete(targetKey: string): Promise<void> {
        if (secretTransport === undefined) return;
        setBusy(true);
        setFailure(undefined);
        setFeedback(undefined);
        try {
            await secretTransport.delete(ctxId, targetKey);
            setFeedback(`Deleted secret ${targetKey}.`);
            await refresh();
        } catch (error) {
            setFailure(errorMessage(error));
        } finally {
            setBusy(false);
        }
    }

    if (secretTransport === undefined) return null;

    return (
        <section className="panel" aria-label="Context Secrets">
            <div className="panel-header">
                <div>
                    <h3>Context Secrets ({secrets.length})</h3>
                    <p className="hint">
                        In-memory secrets scoped strictly to this Context. Values are never echoed back.
                    </p>
                </div>
                <div className="actions">
                    <button
                        disabled={!online || loading || busy}
                        onClick={() => void refresh()}
                        type="button"
                    >
                        {loading ? "Refreshing…" : "Refresh"}
                    </button>
                    <button
                        disabled={disabled}
                        onClick={() => setExpanded((current) => !current)}
                        type="button"
                    >
                        {expanded ? "Hide form" : "Add secret"}
                    </button>
                </div>
            </div>

            {failure === undefined ? null : (
                <p className="error" role="alert">
                    {failure}
                </p>
            )}
            {feedback === undefined ? null : (
                <p className="hint" role="status">
                    {feedback}
                </p>
            )}

            {secrets.length === 0 ? (
                <p className="empty">No secrets stored in this Context.</p>
            ) : (
                <ul>
                    {secrets.map((entry) => (
                        <li key={entry.key}>
                            <strong>{entry.key}</strong> · {entry.bytes} bytes
                            {entry.once ? " · once" : ""}
                            {entry.expiresAtMs === undefined
                                ? ""
                                : ` · expires ${new Date(entry.expiresAtMs).toLocaleTimeString()}`}
                            {" · "}
                            <span>{entry.source}</span>{" "}
                            <button
                                className="danger"
                                disabled={!online || busy || disabled}
                                onClick={() => void handleDelete(entry.key)}
                                type="button"
                            >
                                Delete
                            </button>
                        </li>
                    ))}
                </ul>
            )}

            {expanded ? (
                <form onSubmit={(event) => void handleSubmit(event)}>
                    <div className="actions">
                        <label>
                            Key
                            <input
                                autoComplete="off"
                                disabled={busy || disabled || !online}
                                onChange={(event) => setKey(event.target.value)}
                                placeholder="API_KEY"
                                value={key}
                            />
                        </label>
                        <label>
                            Input
                            <select
                                disabled={busy || disabled || !online}
                                onChange={(event) =>
                                    setMode(event.target.value as "text" | "file")
                                }
                                value={mode}
                            >
                                <option value="text">Masked text</option>
                                <option value="file">File</option>
                            </select>
                        </label>
                        {mode === "text" ? (
                            <label>
                                Secret value
                                <input
                                    autoComplete="new-password"
                                    disabled={busy || disabled || !online}
                                    onChange={(event) => setValue(event.target.value)}
                                    placeholder="Enter secret value"
                                    type="password"
                                    value={value}
                                />
                            </label>
                        ) : (
                            <label>
                                Secret file
                                <input
                                    disabled={busy || disabled || !online}
                                    onChange={(event) =>
                                        setFile(event.target.files?.[0])
                                    }
                                    type="file"
                                />
                            </label>
                        )}
                        <label>
                            TTL (sec)
                            <input
                                disabled={busy || disabled || !online}
                                min={1}
                                onChange={(event) => setTtlSec(event.target.value)}
                                placeholder="Optional"
                                type="number"
                                value={ttlSec}
                            />
                        </label>
                        <label>
                            <input
                                checked={once}
                                disabled={busy || disabled || !online}
                                onChange={(event) => setOnce(event.target.checked)}
                                type="checkbox"
                            />
                            One-time
                        </label>
                        <button
                            disabled={busy || disabled || !online}
                            type="submit"
                        >
                            {busy ? "Saving…" : "Save secret"}
                        </button>
                    </div>
                </form>
            ) : null}
        </section>
    );
}

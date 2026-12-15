import { useEffect, useRef, useState } from "react";
import type { ReverseMigrationDirective } from "@portable-devshell/shared";

import type { WebStore } from "../../state/Store.js";
import { ConfirmationDialog } from "./Confirm.js";

export function ReverseMigrationPanel({
    disabled,
    store,
}: {
    disabled: boolean;
    store: WebStore;
}) {
    const [open, setOpen] = useState(false);
    const [migration, setMigration] =
        useState<ReverseMigrationDirective | null>();
    const [target, setTarget] = useState("");
    const [pin, setPin] = useState("");
    const [error, setError] = useState<string>();
    const [statusError, setStatusError] = useState<string>();
    const [busy, setBusy] = useState(false);
    const [confirm, setConfirm] = useState<"start" | ReverseMigrationDirective>();
    const working = useRef(false);
    const revision = useRef(0);
    const reading = useRef(false);

    async function refresh(): Promise<void> {
        if (working.current || reading.current) return;
        const before = revision.current;
        reading.current = true;
        try {
            const result = await store.domains.reverse.getMigrationStatus();
            if (revision.current === before) {
                setMigration(result.migration);
                setStatusError(undefined);
            }
        } catch (err) {
            if (revision.current === before)
                setStatusError(err instanceof Error ? err.message : String(err));
        } finally {
            reading.current = false;
        }
    }

    useEffect(() => {
        if (!open || disabled) return;
        void refresh();
        const interval = setInterval(() => void refresh(), 5_000);
        return () => {
            clearInterval(interval);
            revision.current++;
        };
    }, [open, disabled, store]);

    const changed = confirm !== undefined && (confirm === "start"
        ? migration !== null
        : migration?.migrationId !== confirm.migrationId);
    const unavailable = disabled || statusError !== undefined;

    async function apply(): Promise<void> {
        if (working.current || unavailable || changed || confirm === undefined) return;
        working.current = true;
        revision.current++;
        setBusy(true);
        setError(undefined);
        try {
            if (confirm === "start") {
                const result = await store.domains.reverse.startMigration({
                    controllerUrl: target.trim(),
                    ...(pin.trim() === "" ? {} : { spkiSha256: pin.trim() }),
                });
                setMigration(result);
            } else {
                const { cancelled } = await store.domains.reverse.cancelMigration(
                    confirm.migrationId,
                );
                setMigration(null);
                if (!cancelled) setError("No active migration to cancel.");
            }
            setConfirm(undefined);
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            working.current = false;
            setBusy(false);
        }
    }

    const completed = migration?.completedInstances ?? [];
    const failures = migration?.failedInstances ?? {};
    const pending = migration?.targetInstances?.filter(
        (name) => !completed.includes(name) && !(name in failures),
    );
    return (
        <article className="detail">
            <div className="instances-heading">
                <h3>Control address migration</h3>
                <button
                    type="button"
                    aria-expanded={open}
                    onClick={() => setOpen((value) => !value)}
                >
                    {open ? "Hide" : "Manage migration"}
                </button>
            </div>
            {open && (
                <>
                    <p className="hint">
                        Move registered Reverse workers to another address of
                        this Control. Keep the old address available until
                        devices confirm the new address. Offline devices receive
                        the directive when they reconnect.
                    </p>
                    {confirm === undefined && (error || statusError) ? (
                        <p role="alert" className="error">
                            {error ?? statusError}
                        </p>
                    ) : null}
                    {migration === undefined ? (
                        <p>{statusError ? "Refresh to retry." : "Loading migration status…"}</p>
                    ) : migration === null ? (
                        <p>No active migration.</p>
                    ) : (
                        <>
                            <dl>
                                <dt>New address</dt>
                                <dd>{migration.controllerUrl}</dd>
                                <dt>Started</dt>
                                <dd>
                                    {new Date(
                                        migration.createdAt,
                                    ).toLocaleString()}
                                </dd>
                                <dt>Confirmed</dt>
                                <dd>
                                    {completed.length}
                                    {migration.targetInstances === undefined
                                        ? ""
                                        : ` / ${migration.targetInstances.length}`}
                                </dd>
                                <dt>Pending</dt>
                                <dd>
                                    {pending?.length ??
                                        "Unknown (legacy directive)"}
                                </dd>
                                <dt>Failed</dt>
                                <dd>{Object.keys(failures).length}</dd>
                            </dl>
                            {completed.length > 0 && (
                                <p>Confirmed: {completed.join(", ")}</p>
                            )}
                            {pending !== undefined && pending.length > 0 && (
                                <p>
                                    Awaiting confirmation: {pending.join(", ")}
                                </p>
                            )}
                            {Object.keys(failures).length > 0 && (
                                <ul>
                                    {Object.entries(failures).map(
                                        ([name, reason]) => (
                                            <li key={name}>
                                                {name}: {reason}
                                            </li>
                                        ),
                                    )}
                                </ul>
                            )}
                            <p className="hint">
                                Cancel stops future migration attempts; it does
                                not move devices that already changed address
                                back.
                            </p>
                            <button
                                disabled={unavailable || busy}
                                type="button"
                                onClick={() => {
                                    setError(undefined);
                                    setConfirm(migration);
                                }}
                            >
                                Cancel migration
                            </button>
                        </>
                    )}
                    {migration === null && (
                        <fieldset
                            disabled={unavailable || busy}
                            style={{ border: 0, padding: 0, margin: 0 }}
                        >
                            <label className="form-field">
                                <span>New Control URL</span>
                                <input
                                    value={target}
                                    placeholder="https://control.example"
                                    onChange={(event) =>
                                        setTarget(event.target.value)
                                    }
                                />
                            </label>
                            <label className="form-field">
                                <span>SPKI SHA-256 (optional)</span>
                                <input
                                    value={pin}
                                    placeholder="sha256/... or 64-char hex"
                                    onChange={(event) =>
                                        setPin(event.target.value)
                                    }
                                />
                                <small className="hint">
                                    Optional TLS public-key pin for self-signed or private CA targets. Leave blank for standard public HTTPS certificates.
                                </small>
                            </label>
                            <button
                                type="button"
                                className="primary"
                                disabled={target.trim() === ""}
                                onClick={() => {
                                    setError(undefined);
                                    setConfirm("start");
                                }}
                            >
                                Start migration
                            </button>
                        </fieldset>
                    )}
                    <button
                        disabled={disabled || busy}
                        type="button"
                        onClick={() => void refresh()}
                    >
                        Refresh migration status
                    </button>
                    {confirm !== undefined && (
                        <ConfirmationDialog
                            actionLabel={
                                confirm === "start"
                                    ? "Start migration"
                                    : "Cancel migration"
                            }
                            busy={busy}
                            disabled={unavailable || changed}
                            error={changed
                                ? "Migration status changed. Close this dialog and review the current status."
                                : error ?? statusError}
                            description={
                                confirm === "start"
                                    ? `Send the new address ${target.trim()} to currently registered Reverse workers? Keep the old address reachable until migration is confirmed.`
                                    : `Cancel migration ${confirm.migrationId} to ${confirm.controllerUrl}? Devices that already persisted the new address will keep it.`
                            }
                            variant="destructive"
                            onCancel={() => {
                                setError(undefined);
                                setConfirm(undefined);
                            }}
                            onConfirm={() => void apply()}
                        />
                    )}
                </>
            )}
        </article>
    );
}

import { type MutableRefObject, useCallback, useEffect, useState } from "react";
import type { ReverseInviteCreateResult, ReverseInviteRecord } from "@portable-devshell/shared";

import type { WebStore } from "../../state/Store.js";
import { useUnsavedChangesGuard } from "../../app/UnsavedChanges.js";
import { copyToClipboard } from "../../app/Clipboard.js";
import { detectClientPlatform, type ClientPlatform } from "../../app/Platform.js";

const TTL_OPTIONS = [
    { label: "2 hours", seconds: 2 * 60 * 60 },
    { label: "1 day (default)", seconds: 24 * 60 * 60 },
    { label: "3 days", seconds: 3 * 24 * 60 * 60 },
    { label: "7 days", seconds: 7 * 24 * 60 * 60 },
];

export function ConnectDevicePanel({
    closeRequestRef,
    disabled,
    onClose,
    store,
}: {
    closeRequestRef?: MutableRefObject<(() => void) | undefined>;
    disabled: boolean;
    onClose(): void;
    store: WebStore;
}) {
    const [label, setLabel] = useState("");
    const [maxUses, setMaxUses] = useState(1);
    const [ttlSeconds, setTtlSeconds] = useState(24 * 60 * 60);
    const [platform, setPlatform] = useState<ClientPlatform>(() => detectClientPlatform());
    const [creating, setCreating] = useState(false);
    const [created, setCreated] = useState<ReverseInviteCreateResult>();
    const [invites, setInvites] = useState<ReverseInviteRecord[]>([]);
    const [error, setError] = useState<string>();
    const [copied, setCopied] = useState<{ invite: ReverseInviteCreateResult; key: string }>();
    const copiedKey = copied?.invite === created ? copied?.key : undefined;
    const unclaimed = created !== undefined && copiedKey === undefined;
    const [pending, setPending] = useState<"close" | "replace">();
    useUnsavedChangesGuard(
        creating || unclaimed,
        "Leave without copying the one-time invite? Its secret cannot be viewed again.",
    );
    const refreshInvites = useCallback(async () => {
        try {
            const result = await store.domains.reverse.listInvites();
            setInvites(result.invites);
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        }
    }, [store]);

    const requestClose = useCallback(() => {
        if (creating) return;
        if (unclaimed) setPending("close");
        else onClose();
    }, [creating, onClose, unclaimed]);

    useEffect(() => {
        if (!closeRequestRef) return;
        closeRequestRef.current = requestClose;
        return () => {
            if (closeRequestRef.current === requestClose) closeRequestRef.current = undefined;
        };
    }, [closeRequestRef, requestClose]);

    useEffect(() => {
        void refreshInvites();
    }, [refreshInvites]);

    async function handleCreate(): Promise<void> {
        setPending(undefined);
        setCreating(true);
        setError(undefined);
        try {
            const result = await store.domains.reverse.createInvite({
                ...(label.trim().length > 0 ? { label: label.trim() } : {}),
                maxUses,
                ttlSeconds,
            });
            setCreated(result);
            setCopied(undefined);
            await refreshInvites();
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            setCreating(false);
        }
    }

    async function handleRevoke(inviteId: string): Promise<void> {
        setError(undefined);
        try {
            await store.domains.reverse.revokeInvite(inviteId);
            await refreshInvites();
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        }
    }

    function copyText(key: string, value: string): void {
        if (created === undefined) return;
        void copyToClipboard(value).then((ok) => {
            if (ok) {
                setCopied({ invite: created, key });
                setPending(undefined);
            }
        });
    }

    return (
        <section aria-label="Connect a device" className="card">
            <div className="instances-heading">
                <h3>Connect a device</h3>
                <button disabled={creating} onClick={requestClose} type="button">
                    Close
                </button>
            </div>
            {pending !== undefined ? (
                <div className="notice" role="alert">
                    <span>
                        You haven&apos;t copied this one-time invite yet. Its secret cannot be
                        viewed again after leaving or replacing it.
                    </span>{" "}
                    <button
                        onClick={() => (pending === "close" ? onClose() : void handleCreate())}
                        type="button"
                    >
                        {pending === "close" ? "Close anyway" : "Replace anyway"}
                    </button>{" "}
                    <button onClick={() => setPending(undefined)} type="button">
                        Keep open
                    </button>
                </div>
            ) : null}
            <p className="hint">
                Generate a time-limited invite to connect one or more remote devices. Each device
                receives its own independent instance and device token.
            </p>
            {error === undefined ? null : (
                <p className="error" role="alert">
                    {error}
                </p>
            )}
            <div className="actions">
                <label>
                    Label{" "}
                    <input
                        disabled={disabled || creating}
                        onChange={(event) => setLabel(event.target.value)}
                        placeholder="e.g. macbook or lab-nodes"
                        type="text"
                        value={label}
                    />
                </label>
                <label>
                    Max devices{" "}
                    <input
                        disabled={disabled || creating}
                        max={100}
                        min={1}
                        onChange={(event) =>
                            setMaxUses(Math.max(1, Math.min(100, Number(event.target.value) || 1)))
                        }
                        type="number"
                        value={maxUses}
                    />
                </label>
                <label>
                    Expires in{" "}
                    <select
                        disabled={disabled || creating}
                        onChange={(event) => setTtlSeconds(Number(event.target.value))}
                        value={ttlSeconds}
                    >
                        {TTL_OPTIONS.map((option) => (
                            <option key={option.seconds} value={option.seconds}>
                                {option.label}
                            </option>
                        ))}
                    </select>
                </label>
                <button
                    className="primary"
                    disabled={disabled || creating}
                    onClick={() => (unclaimed ? setPending("replace") : void handleCreate())}
                    type="button"
                >
                    {creating ? "Creating…" : "Create invite"}
                </button>
            </div>

            {created === undefined ? null : (
                <div className="card">
                    <p>
                        <strong>Invite ready</strong> · expires{" "}
                        {new Date(created.invite.expiresAt).toLocaleString()} · remaining{" "}
                        {created.invite.maxUses - created.invite.usedCount}/{created.invite.maxUses}
                    </p>
                    {created.shareUrl === undefined ? null : (
                        <div>
                            <p className="hint">Share link</p>
                            <code>{created.shareUrl}</code>{" "}
                            <button
                                onClick={() => copyText("share", created.shareUrl!)}
                                type="button"
                            >
                                {copiedKey === "share" ? "Copied" : "Copy link"}
                            </button>
                        </div>
                    )}
                    <div className="actions">
                        {(["macos", "linux", "windows"] as const).map((target) => (
                            <button
                                className={platform === target ? "primary" : undefined}
                                key={target}
                                onClick={() => setPlatform(target)}
                                type="button"
                            >
                                {target === "macos"
                                    ? "macOS"
                                    : target === "linux"
                                      ? "Linux"
                                      : "Windows"}
                            </button>
                        ))}
                    </div>
                    <pre>
                        <code>{created.commands[platform]}</code>
                    </pre>
                    <button
                        onClick={() => copyText("cmd", created.commands[platform])}
                        type="button"
                    >
                        {copiedKey === "cmd" ? "Copied" : "Copy command"}
                    </button>
                </div>
            )}

            {invites.length > 0 ? (
                <div>
                    <h4>Recent invites</h4>
                    <ul>
                        {invites.map((item) => {
                            const expired = Date.parse(item.expiresAt) <= Date.now();
                            const remaining = Math.max(0, item.maxUses - item.usedCount);
                            const status = item.revoked
                                ? "revoked"
                                : expired
                                  ? "expired"
                                  : remaining === 0
                                    ? "exhausted"
                                    : "active";
                            return (
                                <li key={item.inviteId}>
                                    <code>{item.codePrefix}…</code>
                                    {item.label === undefined ? "" : ` (${item.label})`} · {status}{" "}
                                    · {item.usedCount}/{item.maxUses} used · expires{" "}
                                    {new Date(item.expiresAt).toLocaleString()}
                                    {item.enrolledInstances.length > 0
                                        ? ` · devices: ${item.enrolledInstances.join(", ")}`
                                        : ""}
                                    {!item.revoked && !expired && remaining > 0 ? (
                                        <>
                                            {" "}
                                            <button
                                                disabled={disabled}
                                                onClick={() => void handleRevoke(item.inviteId)}
                                                type="button"
                                            >
                                                Revoke
                                            </button>
                                        </>
                                    ) : null}
                                </li>
                            );
                        })}
                    </ul>
                </div>
            ) : null}
        </section>
    );
}

import { useCallback, useEffect, useState } from "react";
import type {
    ReverseInviteCreateResult,
    ReverseInviteRecord,
} from "@portable-devshell/shared";

import type { WebStore } from "../../state/Store.js";

const TTL_OPTIONS = [
    { label: "2 hours", seconds: 2 * 60 * 60 },
    { label: "1 day (default)", seconds: 24 * 60 * 60 },
    { label: "3 days", seconds: 3 * 24 * 60 * 60 },
    { label: "7 days", seconds: 7 * 24 * 60 * 60 },
];

export function ConnectDevicePanel({
    disabled,
    initialInviteCode,
    onClose,
    store,
}: {
    disabled: boolean;
    initialInviteCode?: string;
    onClose(): void;
    store: WebStore;
}) {
    const [label, setLabel] = useState("");
    const [maxUses, setMaxUses] = useState(1);
    const [ttlSeconds, setTtlSeconds] = useState(24 * 60 * 60);
    const [platform, setPlatform] = useState<"linux" | "macos" | "windows">("macos");
    const [creating, setCreating] = useState(false);
    const [created, setCreated] = useState<ReverseInviteCreateResult>();
    const [invites, setInvites] = useState<ReverseInviteRecord[]>([]);
    const [error, setError] = useState<string>();
    const [copiedKey, setCopiedKey] = useState<string>();
    const sharedControllerUrl =
        typeof window !== "undefined"
            ? resolveControllerBaseUrlFromLocation(window.location)
            : "";
    const sharedCommands =
        initialInviteCode !== undefined && initialInviteCode.length > 0
            ? {
                  linux: `DEVSHELL_INVITE_CODE='${initialInviteCode.replaceAll("'", "'\\''")}' devshell-worker enroll --controller '${sharedControllerUrl.replaceAll("'", "'\\''")}'`,
                  macos: `DEVSHELL_INVITE_CODE='${initialInviteCode.replaceAll("'", "'\\''")}' devshell-worker enroll --controller '${sharedControllerUrl.replaceAll("'", "'\\''")}'`,
                  windows: `$env:DEVSHELL_INVITE_CODE='${initialInviteCode}'; devshell-worker enroll --controller '${sharedControllerUrl}'`,
              }
            : undefined;

    const refreshInvites = useCallback(async () => {
        try {
            const result = await store.domains.reverse.listInvites();
            setInvites(result.invites);
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        }
    }, [store]);

    useEffect(() => {
        void refreshInvites();
    }, [refreshInvites]);

    async function handleCreate(): Promise<void> {
        setCreating(true);
        setError(undefined);
        try {
            const result = await store.domains.reverse.createInvite({
                ...(label.trim().length > 0 ? { label: label.trim() } : {}),
                maxUses,
                ttlSeconds,
            });
            setCreated(result);
            setCopiedKey(undefined);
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
        void navigator.clipboard
            ?.writeText(value)
            .then(() => setCopiedKey(key))
            .catch(() => undefined);
    }

    return (
        <section aria-label="Connect a device" className="card">
            <div className="instances-heading">
                <h3>Connect a device</h3>
                <button onClick={onClose} type="button">
                    Close
                </button>
            </div>
            <p className="hint">
                Generate a time-limited invite to connect one or more remote devices. Each
                device receives its own independent instance and device token.
            </p>
            {error === undefined ? null : (
                <p className="error" role="alert">
                    {error}
                </p>
            )}
            {sharedCommands === undefined ? null : (
                <div className="card">
                    <p>
                        <strong>Shared device invite</strong> · run the command below on the
                        target machine to enroll it with this Control server.
                    </p>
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
                        <code>{sharedCommands[platform]}</code>
                    </pre>
                    <button
                        onClick={() => copyText("shared-cmd", sharedCommands[platform])}
                        type="button"
                    >
                        {copiedKey === "shared-cmd" ? "Copied" : "Copy command"}
                    </button>
                </div>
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
                    onClick={() => void handleCreate()}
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
                    <div>
                        <p className="hint">Share link</p>
                        <code>{created.shareUrl}</code>{" "}
                        <button
                            onClick={() => copyText("share", created.shareUrl)}
                            type="button"
                        >
                            {copiedKey === "share" ? "Copied" : "Copy link"}
                        </button>
                    </div>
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
                                    {item.label === undefined ? "" : ` (${item.label})`} · {status} ·{" "}
                                    {item.usedCount}/{item.maxUses} used · expires{" "}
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

function resolveControllerBaseUrlFromLocation(location: Location): string {
    const pathname = location.pathname
        .replace(/\/index\.html$/iu, "")
        .replace(/\/+$/u, "");
    return `${location.origin}${pathname}`;
}

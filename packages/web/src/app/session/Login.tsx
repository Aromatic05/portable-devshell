import { type FormEvent, useState } from "react";

import { getAndroidHost } from "../android/Bridge.js";
import { BrandMarkIcon } from "../../view/component/Icons.js";
import type { WebAuthMode } from "./Session.js";

function AndroidLoginEscape({ disabled }: { disabled: boolean }) {
    const androidHost = getAndroidHost();
    if (androidHost === undefined) return null;
    return (
        <div className="android-login-actions">
            <button
                disabled={disabled}
                onClick={() => androidHost.onRequestRescan?.()}
                type="button"
            >
                Scan New QR
            </button>
            <button
                className="danger"
                disabled={disabled}
                onClick={() => androidHost.onRequestUnbind?.()}
                type="button"
            >
                Disconnect Control
            </button>
        </div>
    );
}

export function Login({
    authMode,
    error,
    onLogin,
    onRetry,
    unreachable = false,
}: {
    authMode?: WebAuthMode;
    error?: string;
    onLogin(token: string): Promise<boolean>;
    onRetry?(): Promise<void>;
    unreachable?: boolean;
}) {
    const [token, setToken] = useState("");
    const [showToken, setShowToken] = useState(false);
    const [submitting, setSubmitting] = useState(false);

    async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
        event.preventDefault();
        setSubmitting(true);
        try {
            if (unreachable && onRetry !== undefined) {
                await onRetry();
            } else if (await onLogin(token)) {
                setToken("");
            }
        } finally {
            setSubmitting(false);
        }
    }

    if (unreachable) {
        return (
            <main className="session">
                <form onSubmit={(event) => void submit(event)}>
                    <div className="session-brand">
                        <BrandMarkIcon size={28} />
                        <h1>portable-devshell</h1>
                    </div>
                    <h2>Control server unreachable</h2>
                    <p className="hint">
                        {error ??
                            "Unable to reach the Control server. Verify it is running and check your network connection."}
                    </p>
                    <button disabled={submitting} type="submit">
                        {submitting ? "Connecting…" : "Retry connection"}
                    </button>
                    <AndroidLoginEscape disabled={submitting} />
                </form>
            </main>
        );
    }

    if (authMode !== "token") {
        return (
            <main className="session">
                <form onSubmit={(event) => void submit(event)}>
                    <div className="session-brand">
                        <BrandMarkIcon size={28} />
                        <h1>portable-devshell</h1>
                    </div>
                    <p>
                        {authMode === "none"
                            ? "Authentication is disabled. Reconnect to restore this session."
                            : "Retry connecting to the Web UI."}
                    </p>
                    {error === undefined ? null : (
                        <p className="error" role="alert">
                            {error}
                        </p>
                    )}
                    <button disabled={submitting} type="submit">
                        {submitting
                            ? "Connecting…"
                            : authMode === "oauth2"
                              ? "Continue with OAuth"
                              : "Reconnect"}
                    </button>
                    <AndroidLoginEscape disabled={submitting} />
                </form>
            </main>
        );
    }

    return (
        <main className="session">
            <form onSubmit={(event) => void submit(event)}>
                <div className="session-brand">
                    <BrandMarkIcon size={28} />
                    <h1>portable-devshell</h1>
                </div>
                <p className="hint">
                    Enter the Web UI access token. On the Control host, look for <code>token</code>{" "}
                    under <code>[web]</code> in the global configuration (default:{" "}
                    <code>~/.devshell/control/config.toml</code>).
                </p>
                <label htmlFor="access-token">Access token</label>
                <span className="token-field">
                    <input
                        autoComplete="current-password"
                        id="access-token"
                        onChange={(event) => setToken(event.target.value)}
                        type={showToken ? "text" : "password"}
                        value={token}
                    />
                    <button
                        aria-label={showToken ? "Hide access token" : "Show access token"}
                        aria-pressed={showToken}
                        className="token-toggle"
                        onClick={() => setShowToken((value) => !value)}
                        type="button"
                    >
                        {showToken ? "Hide" : "Show"}
                    </button>
                </span>
                {error === undefined ? null : (
                    <p className="error" role="alert">
                        {error}
                    </p>
                )}
                <button disabled={submitting || token.length === 0} type="submit">
                    {submitting ? "Signing in…" : "Sign in"}
                </button>
                <AndroidLoginEscape disabled={submitting} />
            </form>
        </main>
    );
}

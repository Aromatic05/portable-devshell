import { useEffect, useMemo, useState } from "react";
import { reverseInviteCommands } from "@portable-devshell/shared";

import { readSharedInvite } from "./Route.js";
import { copyToClipboard } from "./Clipboard.js";
import { detectClientPlatform, type ClientPlatform } from "./Platform.js";

import { createWebDomainSession } from "./transport/Client.js";
import type { WebDomainSession } from "./domain/Session.js";
import { Login } from "./session/Login.js";
import { BrowserWebSession, type WebSession } from "./session/Session.js";
import { useWebApplicationSession } from "./session/Hook.js";
import { Application } from "./Application.js";

function createBrowserSession(): WebSession {
    return new BrowserWebSession();
}

export interface AppProps {
    createDomains?(): WebDomainSession;
    createSession?(): WebSession;
    session?: WebSession;
}

export function App(props: AppProps) {
    const [hash, setHash] = useState(() => window.location.hash);
    useEffect(() => {
        const update = () => setHash(window.location.hash);
        window.addEventListener("hashchange", update);
        return () => window.removeEventListener("hashchange", update);
    }, []);
    const invite = readSharedInvite(hash);
    if (invite === undefined) return <SessionApp {...props} />;
    return <SharedInvite code={invite.code} controllerUrl={invite.controllerUrl} />;
}

function SharedInvite({ code, controllerUrl }: { code: string; controllerUrl: string }) {
    const [platform, setPlatform] = useState<ClientPlatform>(() => detectClientPlatform());
    const [copied, setCopied] = useState(false);
    const command = reverseInviteCommands(code, controllerUrl)[platform];
    return (
        <main className="session">
            <section className="card" aria-label="Shared device invite">
                <h1>Shared device invite</h1>
                <p>Run this command on the device to enroll it with {controllerUrl}.</p>
                <p className="hint">
                    Prerequisite: install <code>devshell-worker</code> on the target device first
                    (via <code>npm i -g @portable-devshell/worker</code> or a prebuilt release
                    binary).
                </p>
                <label>
                    Platform{" "}
                    <select
                        value={platform}
                        onChange={(event) => {
                            setPlatform(event.target.value as typeof platform);
                            setCopied(false);
                        }}
                    >
                        <option value="linux">Linux</option>
                        <option value="macos">macOS</option>
                        <option value="windows">Windows</option>
                    </select>
                </label>
                <pre>
                    <code>{command}</code>
                </pre>
                <button
                    type="button"
                    onClick={() => {
                        void copyToClipboard(command).then((ok) => setCopied(ok));
                    }}
                >
                    {copied ? "Copied" : "Copy command"}
                </button>{" "}
                <a href="#/overview">Open console</a>
            </section>
        </main>
    );
}

function SessionApp({
    createDomains = createWebDomainSession,
    createSession = createBrowserSession,
    session,
}: AppProps) {
    const activeSession = useMemo(() => session ?? createSession(), [createSession, session]);
    const application = useWebApplicationSession(activeSession, createDomains);

    if (application.sessionState === "checking") {
        return (
            <main className="session">
                <p aria-live="polite">Checking session…</p>
            </main>
        );
    }
    if (
        application.sessionState === "login" ||
        application.sessionState === "unreachable" ||
        application.store === undefined
    ) {
        return (
            <Login
                authMode={application.authMode}
                error={application.error}
                onLogin={application.login}
                onRetry={application.retry}
                unreachable={application.sessionState === "unreachable"}
            />
        );
    }
    return (
        <Application
            authMode={application.authMode}
            busy={application.busy}
            error={application.error}
            onLogout={application.logout}
            onReconnect={application.reconnect}
            store={application.store}
        />
    );
}

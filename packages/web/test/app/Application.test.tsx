import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
    asInstanceName,
    type InstanceSnapshot,
    type OperationalOverview,
} from "@portable-devshell/shared";

import type { WebSession } from "../../src/app/session/Session.js";
import type { WebState, WebStore } from "../../src/state/Store.js";
import { App } from "../../src/app/App.js";
import { Application } from "../../src/app/Application.js";
import { WebTestDomains } from "../support/DomainHarness.js";
import {
    pageRoute,
    readHashRoute,
    readSharedInvite,
    useHashRoute,
    webRouteHref,
    type WebRoute,
} from "../../src/app/Route.js";

const snapshot: InstanceSnapshot = {
    connectionState: "connected",
    daemonState: "running",
    lastSeq: 1,
    name: asInstanceName("demo"),
    ready: true,
    status: "ready",
};

const operationalOverview = (
    overrides: Partial<OperationalOverview> = {},
): OperationalOverview => ({
    activity: [],
    alerts: [],
    controller: { pid: 1, uptimeSeconds: 1 },
    counts: {
        failedCalls24h: 0,
        instancesAttention: 0,
        instancesCritical: 0,
        instancesReady: 1,
        instancesTotal: 1,
        pendingApprovals: 0,
    },
    generatedAt: "2026-09-14T10:00:02Z",
    health: "healthy",
    instances: [],
    ...overrides,
});

const setServerStatus = (domains: WebTestDomains, status: "connecting" | "offline" | "online") => {
    Object.assign(domains.server, { state: { ...domains.server.state, status } });
};
const setHash = (hash: string) => {
    window.location.hash = hash;
    fireEvent(window, new HashChangeEvent("hashchange"));
};
const deferred = <T,>() => {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((r) => {
        resolve = r;
    });
    return { promise, resolve };
};
const pendingSession = () => {
    const check = deferred<boolean>();
    const session: WebSession = {
        authMode: async () => "token",
        check: () => check.promise,
        establish: async () => false,
        logout: async () => undefined,
        startOAuth: () => undefined,
    };
    return { resolveCheck: check.resolve, session };
};
const mountApp = (
    opts: {
        hash?: string;
        offline?: boolean;
        session?: Parameters<typeof fakeSession>[0] | WebSession;
        setup?: (domains: WebTestDomains) => void;
    } = {},
) => {
    if (opts.hash !== undefined) window.location.hash = opts.hash;
    const domains = new WebTestDomains();
    if (opts.offline) setServerStatus(domains, "offline");
    opts.setup?.(domains);
    const session =
        opts.session && "check" in opts.session && typeof opts.session.check === "function"
            ? (opts.session as WebSession)
            : fakeSession((opts.session as Parameters<typeof fakeSession>[0]) ?? { check: true });
    const createDomains = vi.fn(() => domains.domains);
    const view = render(<App createDomains={createDomains} session={session} />);
    return { createDomains, domains, session: session as ReturnType<typeof fakeSession>, view };
};

afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    document.title = "";
});

describe("authenticated application shell", () => {
    it("renders discovered Extension pages inside the Web shell instead of navigating to a standalone application", async () => {
        const pageSnapshot = {
            tables: [
                {
                    columns: [
                        { id: "endpoint", label: "Endpoint" },
                        { id: "state", label: "State" },
                    ],
                    id: "endpoints",
                    rows: [
                        {
                            actions: [{ id: "disable", label: "Disable" }],
                            cells: {
                                endpoint: { text: "cloudflare-mcp" },
                                state: { text: "running", tone: "success" as const },
                            },
                            id: "cloudflare-mcp",
                        },
                    ],
                    title: "Endpoints",
                },
            ],
        };
        const readWebPage = vi.fn(async () => pageSnapshot);
        const webAction = vi.fn(async () => pageSnapshot);
        mountApp({
            session: { authMode: "none", check: false, establish: true },
            setup: (d) => {
                d.extension.patch({
                    webPages: [{ extensionId: "access", id: "access", title: "Access" }],
                });
                Object.assign(d.extension, { readWebPage, webAction });
            },
        });

        fireEvent.click(
            await screen.findByRole("button", { name: "Switch page, current Explorer" }),
        );
        fireEvent.click(await screen.findByRole("button", { name: "Access" }));

        expect(window.location.hash).toBe("#/extensions/access");
        expect(await screen.findByText("cloudflare-mcp")).toBeVisible();
        fireEvent.click(screen.getByRole("button", { name: "Disable" }));
        await waitFor(() =>
            expect(webAction).toHaveBeenCalledWith("access", "disable", "cloudflare-mcp"),
        );
        expect(readWebPage).toHaveBeenCalledWith("access");
        window.location.hash = "";
    });

    it("renders discovered Extension applications as Web-domain navigation without invoking them", async () => {
        const readWebPage = vi.fn(async () => ({ tables: [] }));
        mountApp({
            session: { authMode: "none", check: false, establish: true },
            setup: (d) => {
                d.extension.patch({
                    webApplications: [{ extensionId: "agent", id: "agent", title: "Agent" }],
                });
                Object.assign(d.extension, { readWebPage });
            },
        });

        fireEvent.click(
            await screen.findByRole("button", { name: "Switch page, current Explorer" }),
        );
        expect(await screen.findByRole("link", { name: "Agent" })).toHaveAttribute(
            "href",
            "./extensions/agent/",
        );
        expect(readWebPage).not.toHaveBeenCalled();
        const trigger = screen.getByRole("button", { name: "Switch page, current Explorer" });
        fireEvent.keyDown(document, { key: "Escape" });
        await waitFor(() => expect(trigger).toHaveFocus());
    });

    it("keeps the default browser session stable across React renders", async () => {
        const request = vi
            .fn<typeof fetch>()
            .mockResolvedValue(new Response(null, { status: 204 }));
        vi.stubGlobal("fetch", request);
        const domains = new WebTestDomains();
        const createDomains = vi.fn(() => domains.domains);
        render(<App createDomains={createDomains} />);

        expect(await screen.findByRole("heading", { name: "Overview" })).toBeInTheDocument();
        await waitFor(() => expect(createDomains).toHaveBeenCalledOnce());
        expect(request).toHaveBeenCalledTimes(2);
    });

    it("boots auth=none anonymously before creating domains", async () => {
        const { createDomains, session } = mountApp({
            session: { authMode: "none", check: false, establish: true },
        });
        expect(await screen.findByRole("heading", { name: "Overview" })).toBeInTheDocument();
        expect(session.establish).toHaveBeenCalledWith();
        expect(createDomains).toHaveBeenCalledOnce();
    });

    it("hides logout for an already authenticated auth=none session using the runtime mode", async () => {
        const { session } = mountApp({
            session: { authMode: "none", check: true },
            setup: (d) => d.setConfig({ web: { auth: "token" } }),
        });
        await screen.findByRole("heading", { name: "Overview" });
        expect(session.authMode).toHaveBeenCalledOnce();
        expect(screen.queryByRole("button", { name: "Log out" })).not.toBeInTheDocument();
        expect(screen.queryByLabelText("Access token")).not.toBeInTheDocument();
    });

    it("offers anonymous recovery when auth=none session establishment fails", async () => {
        const { session } = mountApp({
            session: { authMode: "none", check: false, establish: false },
        });
        const reconnect = await screen.findByRole("button", { name: "Reconnect" });
        expect(screen.queryByLabelText("Access token")).not.toBeInTheDocument();
        session.establish.mockResolvedValueOnce(true);
        fireEvent.click(reconnect);
        await screen.findByRole("heading", { name: "Overview" });
        expect(session.establish).toHaveBeenLastCalledWith(undefined);
    });

    it("shows token login without submitting an empty bearer token", async () => {
        const { session } = mountApp({ session: { authMode: "token", check: false } });
        expect(await screen.findByRole("button", { name: "Sign in" })).toBeInTheDocument();
        expect(session.establish).not.toHaveBeenCalled();
    });

    it("preserves the entered token when sign-in is rejected", async () => {
        mountApp({ session: { authMode: "token", check: false, establish: false } });
        const token = await screen.findByLabelText("Access token");
        fireEvent.change(token, { target: { value: "secret-token" } });
        fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
        expect(await screen.findByRole("alert")).toHaveTextContent("Sign-in was not accepted.");
        expect(token).toHaveValue("secret-token");
    });

    it("toggles access token visibility without losing the entered token", async () => {
        mountApp({ session: { authMode: "token", check: false } });
        const token = await screen.findByLabelText("Access token");
        fireEvent.change(token, { target: { value: "secret-token" } });
        expect(token).toHaveAttribute("type", "password");
        expect(token).toHaveAttribute("autocomplete", "current-password");

        const show = screen.getByRole("button", { name: "Show access token" });
        expect(show).toHaveAttribute("aria-pressed", "false");
        fireEvent.click(show);
        expect(token).toHaveAttribute("type", "text");
        expect(token).toHaveValue("secret-token");

        const hide = screen.getByRole("button", { name: "Hide access token" });
        expect(hide).toHaveAttribute("aria-pressed", "true");
        fireEvent.click(hide);
        expect(token).toHaveAttribute("type", "password");
        expect(token).toHaveValue("secret-token");
    });

    it("redirects to the OAuth start endpoint when auth=oauth2", async () => {
        const { session } = mountApp({
            session: { authMode: "oauth2", check: false, establish: false },
        });
        await waitFor(() => expect(session.startOAuth).toHaveBeenCalledOnce());
        expect(session.establish).not.toHaveBeenCalled();
        expect(screen.queryByLabelText("Access token")).not.toBeInTheDocument();
    });

    it("keeps a submitted token in component state only and logs out", async () => {
        const { session } = mountApp({ session: { check: false, establish: false } });
        fireEvent.change(await screen.findByLabelText("Access token"), {
            target: { value: "secret-token" },
        });
        fireEvent.click(screen.getByRole("button", { name: "Sign in" }));

        await waitFor(() => expect(session.establish).toHaveBeenLastCalledWith("secret-token"));
        expect(window.localStorage.getItem("token")).toBeNull();
        expect(window.sessionStorage.getItem("token")).toBeNull();

        session.establish.mockResolvedValueOnce(true);
        fireEvent.change(screen.getByLabelText("Access token"), {
            target: { value: "secret-token" },
        });
        fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
        fireEvent.click(await screen.findByRole("button", { name: "Log out" }));
        expect(await screen.findByRole("button", { name: "Sign in" })).toBeInTheDocument();
        await waitFor(() => expect(session.logout).toHaveBeenCalledOnce());
    });

    it("keeps OAuth logged out until the user chooses to sign in again", async () => {
        const { session } = mountApp({ session: { authMode: "oauth2", check: true } });
        fireEvent.click(await screen.findByRole("button", { name: "Log out" }));
        const signin = await screen.findByRole("button", { name: "Continue with OAuth" });
        expect(session.startOAuth).not.toHaveBeenCalled();
        expect(screen.queryByLabelText("Access token")).not.toBeInTheDocument();
        fireEvent.click(signin);
        await waitFor(() => expect(session.startOAuth).toHaveBeenCalledOnce());
    });

    it("restores anonymously if the actual mode changes to none before logout", async () => {
        const { session } = mountApp({
            session: { authMode: "token", check: true, establish: true },
        });
        const logout = await screen.findByRole("button", { name: "Log out" });
        session.authMode.mockResolvedValueOnce("none");
        fireEvent.click(logout);
        await waitFor(() => expect(session.establish).toHaveBeenCalledWith());
        await screen.findByRole("heading", { name: "Overview" });
        expect(screen.queryByRole("button", { name: "Log out" })).not.toBeInTheDocument();
        expect(screen.queryByLabelText("Access token")).not.toBeInTheDocument();
    });

    it("returns to login when reconnect finds an expired session", async () => {
        const { domains, session } = mountApp({ offline: true });
        const close = vi.spyOn(domains.domains, "close");
        await screen.findByRole("button", { name: "Reconnect" });
        session.check.mockResolvedValue(false);
        fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));
        await waitFor(() => expect(session.check.mock.calls.length).toBeGreaterThanOrEqual(2));
        expect(await screen.findByRole("button", { name: "Sign in" })).toBeInTheDocument();
        expect(close).toHaveBeenCalledOnce();
    });

    it("reuses OAuth sign-in when reconnect finds an expired OAuth session", async () => {
        const { domains, session } = mountApp({
            offline: true,
            session: { authMode: "oauth2", check: true },
        });
        const close = vi.spyOn(domains.domains, "close");
        await screen.findByRole("button", { name: "Reconnect" });
        session.check.mockResolvedValue(false);
        fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));
        await waitFor(() => expect(session.startOAuth).toHaveBeenCalledOnce());
        expect(session.authMode).toHaveBeenCalledTimes(2);
        expect(session.establish).not.toHaveBeenCalled();
        expect(screen.queryByRole("button", { name: "Sign in" })).not.toBeInTheDocument();
        expect(close).toHaveBeenCalledOnce();
    });

    it("makes reconnect single-flight while checking the session", async () => {
        const { session } = mountApp({ offline: true });
        await screen.findByRole("button", { name: "Reconnect" });
        const gate = deferred<boolean>();
        session.check.mockImplementation(() => gate.promise);
        fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));
        expect(screen.getByRole("button", { name: "Reconnecting…" })).toBeDisabled();
        fireEvent.click(screen.getByRole("button", { name: "Reconnecting…" }));
        gate.resolve(true);
        await waitFor(() => expect(session.check).toHaveBeenCalledTimes(2));
    });

    it("ignores a superseded bootstrap after the session changes", async () => {
        const first = pendingSession();
        const second = fakeSession({ check: false, establish: false });
        const { createDomains, view } = mountApp({ session: first.session });
        view.rerender(<App createDomains={createDomains} session={second} />);
        expect(await screen.findByRole("button", { name: "Sign in" })).toBeInTheDocument();
        first.resolveCheck(true);
        await Promise.resolve();
        expect(createDomains).not.toHaveBeenCalled();
    });

    it("does not recreate domains after an unmounted bootstrap resolves", async () => {
        const first = pendingSession();
        const { createDomains, view } = mountApp({ session: first.session });
        view.unmount();
        first.resolveCheck(true);
        await Promise.resolve();
        expect(createDomains).not.toHaveBeenCalled();
    });

    it("makes logout single-flight while the session revocation is pending", async () => {
        const gate = deferred<void>();
        const { session } = mountApp();
        session.logout.mockImplementation(() => gate.promise);
        fireEvent.click(await screen.findByRole("button", { name: "Log out" }));
        expect(screen.getByRole("button", { name: "Logging out…" })).toBeDisabled();
        fireEvent.click(screen.getByRole("button", { name: "Logging out…" }));
        gate.resolve();
        expect(await screen.findByRole("button", { name: "Sign in" })).toBeInTheDocument();
        expect(session.logout).toHaveBeenCalledOnce();
    });

    it("disables runtime actions while logout is pending", async () => {
        const gate = deferred<void>();
        const { session } = mountApp({
            setup: (d) => d.setInstances([{ mcpEnabled: true, name: "demo", snapshot }]),
        });
        session.logout.mockImplementation(() => gate.promise);
        await screen.findByRole("heading", { name: "Overview" });
        fireEvent.click(screen.getByRole("button", { name: /demo/u }));
        const stop = await screen.findByRole("button", { name: "Stop" });
        expect(stop).toBeEnabled();
        fireEvent.click(screen.getByRole("button", { name: "Log out" }));
        expect(stop).toBeDisabled();
        gate.resolve();
        expect(await screen.findByRole("button", { name: "Sign in" })).toBeInTheDocument();
    });

    it("shows a failed logout without leaving the application", async () => {
        const { session } = mountApp();
        session.logout.mockRejectedValue(new Error("Session revocation failed"));
        fireEvent.click(await screen.findByRole("button", { name: "Log out" }));
        expect(await screen.findByText("Session revocation failed")).toHaveAttribute(
            "role",
            "alert",
        );
        expect(screen.getByRole("button", { name: "Log out" })).toBeInTheDocument();
    });

    it("shows a session verification error when reconnect checking fails", async () => {
        const { session } = mountApp({ offline: true });
        await screen.findByRole("button", { name: "Reconnect" });
        session.check.mockRejectedValue(new Error("Session unavailable"));
        fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));
        expect(await screen.findByRole("alert")).toBeInTheDocument();
        session.check.mockResolvedValue(true);
        fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));
        await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
    });

    it("clears the ready store before bootstrapping a replacement session", async () => {
        const replacement = pendingSession();
        const { createDomains, domains, view } = mountApp();
        const close = vi.spyOn(domains.domains, "close");
        await screen.findByRole("button", { name: "Log out" });
        view.rerender(<App createDomains={createDomains} session={replacement.session} />);
        expect(close).toHaveBeenCalledOnce();
        replacement.resolveCheck(false);
        expect(await screen.findByRole("button", { name: "Sign in" })).toBeInTheDocument();
    });

    it("exposes direct primary navigation while retaining the responsive Page Switcher", async () => {
        mountApp({
            hash: "#/overview",
            setup: (d) => d.setInstances([{ mcpEnabled: true, name: "demo", snapshot }]),
        });
        await screen.findByRole("heading", { name: "Overview" });
        expect(document.querySelector("main.page-explorer")).not.toBeNull();
        expect(document.querySelector(".app > aside")).toBeNull();

        const primary = screen.getByRole("navigation", { name: "Primary navigation" });
        for (const retired of ["Config", "Connections", "Approvals", "Instances", "Extensions"]) {
            expect(
                within(primary).queryByRole("button", { name: retired }),
            ).not.toBeInTheDocument();
        }
        expect(within(primary).getByRole("button", { name: "Explorer" })).toBeInTheDocument();

        fireEvent.click(screen.getByRole("button", { name: "Manage instances" }));
        expect(await screen.findByRole("heading", { name: "Instances" })).toBeInTheDocument();
        fireEvent.click(await screen.findByRole("button", { name: "demo" }));
        const tabs = screen.getByRole("tablist", { name: "Instance sections" });
        expect(within(tabs).getByRole("tab", { name: "Config" })).toBeInTheDocument();
        expect(within(tabs).queryByRole("tab", { name: "Connections" })).not.toBeInTheDocument();

        setHash("#/extensions");
        expect(document.querySelector("main.page-explorer")).not.toBeNull();
        setHash("#/overview");
        await screen.findByRole("heading", { name: "Overview" });
        fireEvent.click(screen.getByRole("button", { name: "Switch page, current Explorer" }));
        fireEvent.click(
            within(screen.getByLabelText("Pages")).getByRole("button", { name: "Audit" }),
        );
        expect(window.location.hash).toBe("#/audit");
    });

    it("uses Overview summary links as bookmarkable navigation", async () => {
        mountApp({ hash: "#/overview", setup: (d) => d.setOverview(operationalOverview()) });
        const activity = await screen.findByRole("link", { name: "Recent tool calls" });
        expect(activity).toHaveAttribute("href", "#/audit");
        fireEvent.click(activity);
        expect(await screen.findByRole("heading", { name: "Audit" })).toBeInTheDocument();
        expect(window.location.hash).toBe("#/audit");
    });

    it("links each Overview activity directly to its Tool Call", async () => {
        mountApp({
            hash: "#/overview",
            setup: (d) =>
                d.setOverview(
                    operationalOverview({
                        activity: [
                            {
                                callId: "call-direct",
                                completedAt: "2026-09-14T10:00:01Z",
                                instance: asInstanceName("demo"),
                                source: "cli",
                                startedAt: "2026-09-14T10:00:00Z",
                                status: "completed",
                                toolName: "file_read",
                            },
                        ],
                    }),
                ),
        });
        expect(
            await screen.findByRole("link", { name: /demo.*file_read.*completed/u }),
        ).toHaveAttribute("href", "#/audit/instance/demo/call/call-direct");
    });

    it("lets the user dismiss stale global errors", async () => {
        mountApp({
            setup: (d) =>
                Object.assign(d.domains, {
                    load: vi.fn(async () => {
                        throw new Error("Control offline");
                    }),
                }),
        });
        expect(await screen.findByRole("alert")).toHaveTextContent("Control offline");
        fireEvent.click(screen.getByRole("button", { name: "Dismiss error" }));
        await waitFor(() => expect(screen.queryByText("Control offline")).not.toBeInTheDocument());
    });
});

describe("application chrome", () => {
    it("sets the document title from the active route and message context", async () => {
        mountApp({
            hash: "#/overview",
            setup: (d) => d.setInstances([{ mcpEnabled: true, name: "demo", snapshot }]),
        });
        const steps: Array<{
            hash?: string;
            heading: Parameters<typeof screen.findByRole>[1];
            title: string;
        }> = [
            { heading: { name: "Overview" }, title: "Overview — portable-devshell" },
            {
                hash: "#/instances",
                heading: { name: "Instances" },
                title: "Instances — portable-devshell",
            },
            {
                hash: "#/instances/demo",
                heading: { level: 2, name: "demo" },
                title: "Instances · demo — portable-devshell",
            },
            {
                hash: "#/messages",
                heading: { level: 3, name: "Messages" },
                title: "Messages — portable-devshell",
            },
            {
                hash: "#/messages/demo/ctx-a",
                heading: { name: "ctx-a" },
                title: "Messages · demo — portable-devshell",
            },
        ];
        for (const s of steps) {
            if (s.hash) setHash(s.hash);
            await screen.findByRole("heading", s.heading);
            expect(document.title).toBe(s.title);
        }
    });

    it("badges Explorer with the count needing attention", async () => {
        mountApp({
            hash: "#/overview",
            setup: (d) =>
                d.setOverview(
                    operationalOverview({
                        counts: {
                            failedCalls24h: 0,
                            instancesAttention: 2,
                            instancesCritical: 1,
                            instancesReady: 0,
                            instancesTotal: 3,
                            pendingApprovals: 0,
                        },
                        health: "attention",
                    }),
                ),
        });
        await screen.findByRole("heading", { name: "Overview" });
        const primary = screen.getByRole("navigation", { name: "Primary navigation" });
        await waitFor(() =>
            expect(within(primary).getByRole("button", { name: /Explorer/ })).toHaveTextContent(
                "3",
            ),
        );
    });

    it("hides the Explorer badge when nothing needs attention", async () => {
        mountApp({ hash: "#/overview" });
        await screen.findByRole("heading", { name: "Overview" });
        const primary = screen.getByRole("navigation", { name: "Primary navigation" });
        expect(
            within(within(primary).getByRole("button", { name: "Explorer" })).queryByText(/\d/u),
        ).not.toBeInTheDocument();
    });

    it("hides stale direct transport link label when the Control server goes offline", async () => {
        mountApp({
            hash: "#/overview",
            offline: true,
            setup: (d) =>
                Object.assign(d.domains, {
                    transportLink: { candidateType: "host", mode: "webrtc", rttMs: 0 },
                }),
        });
        await screen.findByRole("heading", { name: "Overview" });
        expect(screen.getByText("Offline")).toBeInTheDocument();
        expect(screen.queryByText(/Direct · 0ms/u)).not.toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Diagnostics" })).toBeInTheDocument();
    });

    it("reports server unreachability when reconnect fails with a network TypeError", async () => {
        const { session } = mountApp({ hash: "#/overview", offline: true });
        await screen.findByRole("heading", { name: "Overview" });
        session.check.mockRejectedValueOnce(new TypeError("Failed to fetch"));
        fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));
        expect(await screen.findByRole("alert")).toHaveTextContent(
            "Unable to reach the Control server.",
        );
    });
});

describe("application notice feedback", () => {
    it("auto-dismisses a success notice after five seconds", () => {
        vi.useFakeTimers();
        window.location.hash = "#/overview";
        const { emit, store } = fakeApplicationStore();
        render(
            <Application
                onLogout={async () => undefined}
                onReconnect={async () => undefined}
                store={store}
            />,
        );
        act(() => emit({ notice: "Configuration saved." }));
        expect(screen.getByText("Configuration saved.")).toBeInTheDocument();
        act(() => vi.advanceTimersByTime(4_999));
        expect(screen.getByText("Configuration saved.")).toBeInTheDocument();
        act(() => vi.advanceTimersByTime(1));
        expect(screen.queryByText("Configuration saved.")).not.toBeInTheDocument();
    });

    it("restarts the auto-dismiss timer when the notice text changes", () => {
        vi.useFakeTimers();
        window.location.hash = "#/overview";
        const { emit, store } = fakeApplicationStore();
        render(
            <Application
                onLogout={async () => undefined}
                onReconnect={async () => undefined}
                store={store}
            />,
        );
        act(() => emit({ notice: "First notice." }));
        act(() => vi.advanceTimersByTime(4_000));
        act(() => emit({ notice: "Second notice." }));
        act(() => vi.advanceTimersByTime(4_000));
        expect(screen.getByText("Second notice.")).toBeInTheDocument();
        act(() => vi.advanceTimersByTime(1_000));
        expect(screen.queryByText("Second notice.")).not.toBeInTheDocument();
    });
});

function fakeApplicationStore(): { emit(patch: Partial<WebState>): void; store: WebStore } {
    const domains = new WebTestDomains();
    let state: WebState = { operations: {} };
    const listeners = new Set<() => void>();
    const notify = () => {
        for (const listener of listeners) listener();
    };
    const store = {
        domains: domains.domains,
        get state() {
            return state;
        },
        subscribe(listener: () => void) {
            listeners.add(listener);
            return () => listeners.delete(listener);
        },
        setOverviewActive() {},
        dismissFeedback(kind: "error" | "notice") {
            state =
                kind === "error" ? { ...state, error: undefined } : { ...state, notice: undefined };
            notify();
        },
        refreshAudit: async () => undefined,
        refreshMessages: async () => undefined,
    } as unknown as WebStore;
    return {
        emit: (patch) => {
            state = { ...state, ...patch };
            notify();
        },
        store,
    };
}

function fakeSession(result: {
    authMode?: "none" | "oauth2" | "token";
    check: boolean;
    establish?: boolean;
}) {
    return {
        authMode: vi.fn(async () => result.authMode ?? "token"),
        check: vi.fn(async () => result.check),
        establish: vi.fn(async () => result.establish ?? false),
        logout: vi.fn(async () => undefined),
        startOAuth: vi.fn(() => undefined),
    };
}

function RouteProbe() {
    const [route, navigate] = useHashRoute();
    return (
        <>
            <output>{webRouteHref(route)}</output>
            <button onClick={() => navigate(pageRoute("terminal"))}>Terminal</button>
        </>
    );
}

describe("hash routing", () => {
    it("round-trips instance selections, Messages, and Audit hierarchy through bookmarkable URLs", () => {
        const routes: WebRoute[] = [
            { page: "instances", instance: "dev/main" },
            { page: "instances", instance: "dev/main", view: "config" },
            { page: "messages", view: "contexts" },
            { page: "messages", view: "thread", instance: "dev/main", ctxId: "ctx alpha" },
            { page: "audit", view: "timeline", scope: { kind: "all" } },
            { page: "audit", view: "timeline", scope: { kind: "instance", instance: "dev/main" } },
            {
                page: "audit",
                view: "timeline",
                scope: { kind: "context", instance: "dev/main", ctxId: "ctx alpha" },
            },
            {
                page: "audit",
                view: "call",
                instance: "dev/main",
                ctxId: "ctx alpha",
                callId: "call/1",
            },
            { page: "audit", view: "call", instance: "dev/main", callId: "call/2" },
        ];
        for (const route of routes) expect(readHashRoute(webRouteHref(route))).toEqual(route);
    });

    it("rejects invalid shared Invite codes and uses the separate enrollment entrance without login", () => {
        const code = `inv_${"a".repeat(32)}`;
        const controllerUrl = "https://reverse.example.test/worker";
        const hash = (invite: string) =>
            `#connect?${new URLSearchParams({ invite, controller: controllerUrl })}`;
        expect(readSharedInvite(hash(`${code}'\n`))).toBeUndefined();
        expect(readSharedInvite(hash(code))).toEqual({ code, controllerUrl });
        window.location.hash = hash(code);
        const createSession = vi.fn<() => WebSession>();
        render(<App createSession={createSession} />);
        expect(createSession).not.toHaveBeenCalled();
        fireEvent.change(screen.getByLabelText("Platform"), { target: { value: "windows" } });
        expect(screen.getByText(new RegExp(`--controller '${controllerUrl}'`))).toBeInTheDocument();
        window.location.hash = "";
    });

    it("rejects retired browser aliases while retaining canonical Audit and Instance routes", () => {
        for (const alias of [
            "#/activity",
            "#/approvals",
            "#/goals",
            "#/config/dev%2Fmain",
            "#/connections/dev%2Fmain",
        ]) {
            expect(readHashRoute(alias)).toEqual(pageRoute("overview"));
        }
        expect(readHashRoute("#/audit")).toEqual(pageRoute("audit"));
        expect(readHashRoute("#/instances/dev%2Fmain?view=config")).toEqual({
            page: "instances",
            instance: "dev/main",
            view: "config",
        });
        expect(readHashRoute("#/instances/dev%2Fmain?view=connections")).toEqual({
            page: "instances",
            instance: "dev/main",
        });
    });

    it("keeps a bookmarkable route and responds to back and forward hash changes", () => {
        window.location.hash = "#/instances";
        render(<RouteProbe />);
        expect(screen.getByText("#/instances")).toBeInTheDocument();
        fireEvent.click(screen.getByRole("button", { name: "Terminal" }));
        expect(window.location.hash).toBe("#/terminal");
        expect(screen.getByText("#/terminal")).toBeInTheDocument();
        setHash("#/audit/context/demo/ctx-a");
        expect(screen.getByText("#/audit/context/demo/ctx-a")).toBeInTheDocument();
        window.location.hash = "#/messages/demo/ctx-a";
        fireEvent(window, new PopStateEvent("popstate"));
        expect(screen.getByText("#/messages/demo/ctx-a")).toBeInTheDocument();
    });
});

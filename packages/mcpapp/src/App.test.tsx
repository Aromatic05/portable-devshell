import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, test, vi } from "vitest";

const host = vi.hoisted(() => ({
    actions: [] as Array<{ name: string; arguments: Record<string, unknown> }>,
    recovery: undefined as
        undefined | ((request: Record<string, unknown>) => Record<string, unknown>),
    actionResult: undefined as undefined | Record<string, unknown>,
    sent: [] as unknown[],
    modelContexts: [] as unknown[],
    failModelContext: false,
    failSend: false,
    bootstrapCapability: undefined as undefined | Record<string, unknown>,
    bootstrapCalls: 0,
    teardownRequests: 0,
    resizeSubscriptions: 0,
    availableDisplayModes: ["inline"] as string[],
    displayMode: "inline",
    modeAccepted: true,
    modeRequests: [] as string[],
    clients: [] as Array<{
        ontoolinput?: (input: { arguments?: Record<string, unknown> }) => void;
        ontoolresult?: (result: unknown) => void;
        onclose?: () => void;
        onhostcontextchanged?: (context: { displayMode?: string }) => void;
    }>,
}));

vi.mock("@modelcontextprotocol/ext-apps/app-with-deps", () => ({
    App: class {
        ontoolinput?: (input: { arguments?: Record<string, unknown> }) => void;
        ontoolresult?: (result: unknown) => void;
        onclose?: () => void;
        readonly options: { autoResize?: boolean };
        constructor(
            _info: unknown,
            _capabilities: unknown,
            options: { autoResize?: boolean } = {},
        ) {
            this.options = options;
            host.clients.push(this);
        }
        async connect() {
            if (this.options.autoResize) this.setupSizeChangedNotifications();
        }
        getHostContext() {
            return {
                displayMode: host.displayMode,
                availableDisplayModes: host.availableDisplayModes,
            };
        }
        async requestDisplayMode(params: { mode: "inline" | "fullscreen" }) {
            host.modeRequests.push(params.mode);
            if (host.modeAccepted) host.displayMode = params.mode;
            return { mode: host.displayMode };
        }
        async requestTeardown() {
            host.teardownRequests++;
        }
        setupSizeChangedNotifications() {
            host.resizeSubscriptions++;
            return () => undefined;
        }
        async callServerTool(params: { name: string; arguments: Record<string, unknown> }) {
            if (params.name === "mcpapp_open") {
                host.bootstrapCalls++;
                return {
                    isError: host.bootstrapCapability === undefined,
                    content: [],
                    structuredContent: { status: "ready" },
                    _meta: { "portable-devshell/mcpapp": host.bootstrapCapability },
                };
            }
            host.actions.push(params);
            if (params.name === "mcpapp_reentry" && host.recovery) {
                return {
                    isError: false,
                    content: [],
                    structuredContent: host.recovery(params.arguments),
                };
            }
            return {
                isError: false,
                content: [],
                structuredContent: host.actionResult ?? { status: "applied" },
            };
        }
        async updateModelContext(value: unknown) {
            host.modelContexts.push(value);
            if (host.failModelContext) throw new Error("Host rejected model context");
            return {};
        }
        async sendMessage(value: unknown) {
            host.sent.push(value);
            if (host.failSend) throw new Error("Host delivery outcome unknown");
            return { isError: false };
        }
        async close() {}
    },
    applyDocumentTheme: vi.fn(),
    applyHostFonts: vi.fn(),
    applyHostStyleVariables: vi.fn(),
}));

import { AppView } from "./App.js";
import { ToolCallCard } from "./ToolCall.js";
import { writeToolCallDisplay } from "./Preferences.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | undefined;
let container: HTMLDivElement | undefined;
const originalFetch = globalThis.fetch;
const BASE_LIVE_URL = "https://devshell.example/api/live/demo/workspace";

const jsonRes = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const holdWatch = (init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
            "abort",
            () => reject(new DOMException("Aborted", "AbortError")),
            { once: true },
        );
    });
const makeCap = (ctxId: string, token: string, liveBaseUrl = BASE_LIVE_URL) => ({
    ctxId,
    token,
    liveBaseUrl,
});
const mount = async (element: ReactElement = <AppView />) => {
    if (!container) {
        container = document.createElement("div");
        document.body.append(container);
    }
    if (!root) root = createRoot(container);
    await act(async () => {
        root?.render(element);
    });
    return container;
};
const unmount = async () => {
    await act(async () => {
        root?.unmount();
        root = undefined;
    });
};
const deliverCap = async (
    cap: ReturnType<typeof makeCap>,
    structuredContent?: Record<string, unknown>,
) => {
    await act(async () => {
        host.clients.at(-1)?.ontoolresult?.({
            ...(structuredContent ? { structuredContent } : {}),
            _meta: { "portable-devshell/mcpapp": cap },
        });
        await Promise.resolve();
    });
};
const serveSnapshot = (
    state: unknown,
    opts?: { onSnapshot?: () => void; throwUnexpected?: boolean },
) => {
    globalThis.fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("/snapshot")) {
            opts?.onSnapshot?.();
            return Promise.resolve(jsonRes(state));
        }
        if (!opts?.throwUnexpected || url.includes("/watch")) return holdWatch(init);
        throw new Error(`Unexpected request: ${url}`);
    }) as typeof fetch;
};
const forbidFetch = (msg: string) => {
    globalThis.fetch = vi.fn(() => {
        throw new Error(msg);
    }) as typeof fetch;
};
const btn = (name: string) =>
    Array.from(container!.querySelectorAll("button")).find((el) => el.textContent === name);
const clickEl = async (el: Element | null | undefined) => {
    await act(async () => {
        if (el instanceof HTMLElement) el.click();
        else el?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
};
const clickBtn = (name: string) => clickEl(btn(name));
const withWindowGlobals = async (
    opts: { openai?: unknown; toolName?: string },
    fn: () => Promise<void>,
) => {
    const prevOpenai = (window as Window & { openai?: unknown }).openai;
    const prevName = document.documentElement.getAttribute("data-tool-name");
    if ("openai" in opts) Object.assign(window, { openai: opts.openai });
    if (opts.toolName !== undefined)
        document.documentElement.setAttribute("data-tool-name", opts.toolName);
    try {
        await fn();
    } finally {
        Object.assign(window, { openai: prevOpenai });
        if (prevName === null) document.documentElement.removeAttribute("data-tool-name");
        else document.documentElement.setAttribute("data-tool-name", prevName);
    }
};
const makeWidgetStateHost = () => {
    let widgetState: Record<string, unknown> = {};
    return {
        get state() {
            return widgetState;
        },
        openai: {
            get widgetState() {
                return widgetState;
            },
            setWidgetState(next: unknown) {
                widgetState = next as Record<string, unknown>;
            },
        },
    };
};
const makeRecovery =
    (message: string, modelContext: Record<string, unknown>) => (req: Record<string, unknown>) => {
        if (req.action === "claim") return { claimed: true, delivery: { message, modelContext } };
        if (req.action === "validate") return { valid: true };
        if (req.action === "attempt") return { attempted: true };
        return {};
    };
const dispatchHostToolResult = async (result: Record<string, unknown>) => {
    await act(async () => {
        window.dispatchEvent(
            new MessageEvent("message", {
                source: window.parent,
                data: { method: "ui/notifications/tool-result", params: { result } },
            }),
        );
    });
};
const dispatchSetGlobals = async (globals: Record<string, unknown>) => {
    await act(async () => {
        window.dispatchEvent(new CustomEvent("openai:set_globals", { detail: { globals } }));
    });
};

afterEach(async () => {
    if (root) await unmount();
    container?.remove();
    container = undefined;
    host.clients.length = 0;
    host.actions.length = 0;
    host.recovery = undefined;
    host.actionResult = undefined;
    host.sent.length = 0;
    host.modelContexts.length = 0;
    host.failModelContext = false;
    host.failSend = false;
    host.bootstrapCapability = undefined;
    host.bootstrapCalls = 0;
    host.teardownRequests = 0;
    host.resizeSubscriptions = 0;
    host.availableDisplayModes = ["inline"];
    host.displayMode = "inline";
    host.modeAccepted = true;
    host.modeRequests.length = 0;
    globalThis.fetch = originalFetch;
    writeToolCallDisplay(true);
});

test("connects to the MCP Apps host without manufacturing workspace state", async () => {
    const el = await mount();
    expect(el.textContent).toContain("Connected");
    expect(el.textContent).toContain("Waiting for workspace");
    expect(el.textContent).not.toContain("Approval required");

    await act(async () => {
        host.clients[0]?.ontoolinput?.({ arguments: { ctxId: "ctx-m1", token: "private-token" } });
    });
    expect(el.textContent).toContain("Context · ctx-m1");
    expect(el.textContent).not.toContain("private-token");

    await act(async () => host.clients[0]?.onclose?.());
    expect(el.textContent).toContain("Disconnected");
});

test("reads live workspace state from private MCP metadata without displaying bearer tokens", async () => {
    const calls: Array<{
        url: string;
        authorization?: string;
        credentials?: string;
        signal?: AbortSignal;
    }> = [];
    const snapshot = {
        ctxId: "ctx-live",
        instance: "demo",
        cursor: 6,
        agentBusy: true,
        presentation: {
            primary: { id: "approval-a", title: "Approval required", detail: "Inspect change" },
            work: [
                {
                    id: "goal-a",
                    title: "Build portable devshell",
                    badge: "Goal · active",
                    progress: { current: 1, total: 3 },
                },
            ],
            background: [],
        },
    };
    globalThis.fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        calls.push({
            url,
            authorization: new Headers(init?.headers).get("Authorization") ?? undefined,
            credentials: init?.credentials,
            signal: init?.signal ?? undefined,
        });
        if (url.includes("/snapshot")) return Promise.resolve(jsonRes(snapshot));
        if (url.includes("/watch")) return holdWatch(init);
        throw new Error(`Unexpected request: ${url}`);
    }) as typeof fetch;

    const el = await mount();
    await deliverCap(makeCap("ctx-live", "private-authorization-token"), { ctxId: "ctx-live" });
    await vi.waitFor(() => {
        expect(el.textContent).toContain("Build portable devshell");
        expect(el.textContent).toContain("An approval is awaiting your decision.");
    });
    expect(el.textContent).not.toContain("private-authorization-token");
    expect(calls[0]?.url).toContain("/snapshot?ctxId=ctx-live");
    expect(calls[0]?.authorization).toBe("Bearer private-authorization-token");
    expect(calls[0]?.credentials).toBe("omit");
    expect(calls.some((c) => c.url.includes("/watch?cursor=6&ctxId=ctx-live"))).toBe(true);

    await act(async () => host.clients[0]?.ontoolinput?.({ arguments: { ctxId: "ctx-new" } }));
    expect(el.textContent).not.toContain("An approval is awaiting your decision.");
    expect(el.textContent).not.toContain("Build portable devshell");
    expect(el.textContent).toContain("Context · ctx-new");
    expect(calls.at(-1)?.signal?.aborted).toBe(true);
    await unmount();
    expect(calls.at(-1)?.signal?.aborted).toBe(true);
});

test("revoked MCP App Lease removes stale UI and private persisted credentials", async () => {
    const ws = makeWidgetStateHost();
    const snapshot = {
        ctxId: "ctx-revoked",
        instance: "demo",
        cursor: 7,
        agentBusy: true,
        presentation: {
            primary: { id: "approval", title: "Sensitive approval" },
            work: [],
            background: [],
        },
    };
    globalThis.fetch = vi.fn((input: RequestInfo | URL) =>
        Promise.resolve(String(input).includes("/snapshot") ? jsonRes(snapshot) : jsonRes({}, 401)),
    ) as typeof fetch;
    await withWindowGlobals({ openai: ws.openai }, async () => {
        const el = await mount();
        await deliverCap(makeCap("ctx-revoked", "expired-test-bearer-token"));
        await vi.waitFor(() => {
            expect(el.textContent).toContain("MCP App authorization expired");
            expect(el.textContent).not.toContain("Sensitive approval");
        });
        expect(el.querySelector(".workspace-status")?.textContent).toContain(
            "Authorization expired",
        );
        expect(el.querySelector("main")?.getAttribute("data-status")).toBe("disconnected");
        expect(el.textContent).not.toContain("Live reconnecting");
        expect(el.textContent).not.toContain("Workspace connected");
        expect(el.textContent).toContain("Reopen Workspace from the active DevShell Context");
        expect(JSON.stringify(ws.state)).not.toContain("expired-test-bearer-token");
    });
});

test("MCPApp user controls use callServerTool with Context, revision and confirmation", async () => {
    const snapshot = {
        ctxId: "ctx-human",
        instance: "demo",
        cursor: 9,
        agentBusy: true,
        presentation: {
            primary: {
                id: "approval-one",
                title: "Approval required",
                actions: [
                    { id: "approve", label: "Approve" },
                    { id: "deny", label: "Deny", confirmation: { message: "Deny?" } },
                ],
            },
            work: [
                {
                    id: "goal-one",
                    title: "Deploy securely",
                    actions: [{ id: "goal-pause", label: "Pause", expectedRevision: 7 }],
                },
            ],
            background: [],
        },
    };
    let reads = 0;
    serveSnapshot(snapshot, { onSnapshot: () => reads++, throwUnexpected: true });
    const el = await mount();
    await deliverCap(makeCap("ctx-human", "valid-test-bearer-token"));
    await vi.waitFor(() => expect(el.textContent).toContain("Deploy securely"));

    await clickBtn("Pause");
    await vi.waitFor(() => expect(host.actions).toHaveLength(1));
    expect(host.actions[0]).toEqual({
        name: "mcpapp_action",
        arguments: {
            ctxId: "ctx-human",
            itemId: "goal-one",
            actionId: "goal-pause",
            expectedRevision: 7,
            requestId: expect.any(String),
        },
    });
    expect(reads).toBeGreaterThan(1);

    await clickBtn("Deny");
    expect(host.actions).toHaveLength(1);
    await clickBtn("Confirm Deny");
    expect(host.actions).toHaveLength(2);
    expect(host.actions[1]).toEqual({
        name: "mcpapp_action",
        arguments: {
            ctxId: "ctx-human",
            itemId: "approval-one",
            actionId: "deny",
            requestId: expect.any(String),
        },
    });
    expect(host.modeRequests).toEqual([]);
    expect(el.textContent).toContain("An approval is awaiting your decision.");
});

test("server Goal recovery intent delivers model context and one Host message after claim", async () => {
    const state = {
        ctxId: "ctx-recovery",
        instance: "demo",
        cursor: 16,
        agentBusy: false,
        presentation: {
            work: [{ id: "goal-recovered", title: "Continue a Goal" }],
            background: [],
        },
        reentry: {
            pending: true,
            directives: [
                {
                    kind: "reentry",
                    id: "receipt-goal-resume",
                    intent: "goal-resume",
                    sourceId: "goal-recovered",
                },
            ],
        },
    };
    host.recovery = makeRecovery("Resume Context-owned Goal", {
        structuredContent: { portableDevshellMcpApp: { ctxId: "ctx-recovery" } },
    });
    serveSnapshot(state, { throwUnexpected: true });
    await mount();
    await deliverCap(makeCap("ctx-recovery", "authorized-private-token"));

    await vi.waitFor(() => expect(host.sent).toHaveLength(1));
    expect(host.modelContexts).toHaveLength(1);
    expect(JSON.stringify(host.modelContexts[0])).toContain("ctx-recovery");
    expect(host.sent[0]).toEqual({
        role: "user",
        content: [{ type: "text", text: "Resume Context-owned Goal" }],
    });
    await vi.waitFor(() =>
        expect(
            host.actions.filter((v) => v.name === "mcpapp_reentry").map((v) => v.arguments.action),
        ).toEqual(["claim", "validate", "attempt", "report"]),
    );
    expect(host.actions[0]?.arguments).toEqual(
        expect.objectContaining({
            ctxId: "ctx-recovery",
            directiveId: "receipt-goal-resume",
            sourceId: "goal-recovered",
            intent: "goal-resume",
        }),
    );
    expect(host.actions[3]?.arguments.outcome).toBe("accepted");
    await act(async () => host.clients[0]?.ontoolinput?.({ arguments: { ctxId: "ctx-other" } }));
    expect(host.sent).toHaveLength(1);
});

test("server Goal resume directive delivers exactly one Host message", async () => {
    const state = {
        ctxId: "ctx-goal",
        instance: "demo",
        cursor: 18,
        agentBusy: false,
        presentation: { work: [{ id: "goal-one", title: "Continue Goal" }], background: [] },
        reentry: {
            pending: true,
            directives: [
                {
                    kind: "reentry",
                    id: "goal-receipt",
                    intent: "goal-resume",
                    sourceId: "goal-one",
                },
            ],
        },
    };
    host.recovery = makeRecovery("Resume authorized Goal", {
        structuredContent: { goal: "goal-one" },
    });
    serveSnapshot(state, { throwUnexpected: true });
    const el = await mount();
    await deliverCap(makeCap("ctx-goal", "private-goal-lease"));

    await vi.waitFor(() =>
        expect(host.actions.map((v) => v.arguments.action)).toEqual([
            "claim",
            "validate",
            "attempt",
            "report",
        ]),
    );
    expect(
        host.actions.every(
            (v) =>
                v.arguments.intent === "goal-resume" &&
                v.arguments.sourceId === "goal-one" &&
                v.arguments.directiveId === "goal-receipt",
        ),
    ).toBe(true);
    expect(host.sent).toEqual([
        { role: "user", content: [{ type: "text", text: "Resume authorized Goal" }] },
    ]);
    expect(host.modelContexts).toHaveLength(1);
    expect(el.textContent).not.toContain("private-goal-lease");
});

async function mountRecoveryFailure(kind: "model-context" | "send-message") {
    host.failModelContext = kind === "model-context";
    host.failSend = kind === "send-message";
    host.recovery = makeRecovery("Resume Goal after failed Host handoff", {
        structuredContent: { portableDevshellMcpApp: { ctxId: "ctx-failure" } },
    });
    serveSnapshot(
        {
            ctxId: "ctx-failure",
            instance: "demo",
            cursor: 12,
            agentBusy: false,
            presentation: { work: [], background: [] },
            reentry: {
                pending: true,
                directives: [
                    {
                        kind: "reentry",
                        id: "receipt-failure",
                        intent: "goal-resume",
                        sourceId: "goal-a",
                    },
                ],
            },
        },
        { throwUnexpected: true },
    );
    await mount();
    await deliverCap(makeCap("ctx-failure", "private-reentry-capability"));
}

test("React MCP App releases a claimed Reentry when Host model-context injection fails", async () => {
    await mountRecoveryFailure("model-context");
    await vi.waitFor(() =>
        expect(host.actions.map((c) => c.arguments.action)).toEqual([
            "claim",
            "validate",
            "release",
        ]),
    );
    expect(host.modelContexts).toHaveLength(1);
    expect(host.sent).toHaveLength(0);
    expect(host.actions.some((c) => c.arguments.action === "attempt")).toBe(false);
    expect(container!.textContent).toContain("Host rejected model context");
});

test("React MCP App reports uncertain Host delivery without replaying a Reentry", async () => {
    await mountRecoveryFailure("send-message");
    await vi.waitFor(() =>
        expect(host.actions.map((c) => c.arguments.action)).toEqual([
            "claim",
            "validate",
            "attempt",
            "report",
        ]),
    );
    expect(host.actions.at(-1)?.arguments.outcome).toBe("uncertain");
    expect(host.sent).toHaveLength(1);
    expect(host.modelContexts).toHaveLength(1);
    await vi.waitFor(() =>
        expect(container!.textContent).toContain(
            "Unable to confirm whether the Goal continuation was delivered",
        ),
    );
    await act(async () => await Promise.resolve());
    expect(host.actions.filter((c) => c.arguments.action === "claim")).toHaveLength(1);
    expect(host.sent).toHaveLength(1);
});

test("reads complete ChatGPT toolResponseMetadata before the SDK emits a tool-result event", async () => {
    const cap = makeCap("ctx-globals", "private-token-via-global-metadata");
    const calls: string[] = [];
    globalThis.fetch = vi.fn((url: RequestInfo | URL, init?: RequestInit) => {
        calls.push(String(url));
        if (String(url).includes("/snapshot")) {
            return Promise.resolve(
                jsonRes({
                    ctxId: cap.ctxId,
                    instance: "demo",
                    cursor: 12,
                    agentBusy: false,
                    presentation: {
                        primary: {
                            id: "approval-1",
                            title: "Approval required",
                            detail: "Review release",
                        },
                        work: [],
                        background: [],
                    },
                }),
            );
        }
        return holdWatch(init);
    }) as typeof fetch;

    await withWindowGlobals(
        {
            openai: {
                toolResponseMetadata: {
                    mcp_tool_result: { _meta: { "portable-devshell/mcpapp": cap } },
                },
            },
        },
        async () => {
            const el = await mount();
            await vi.waitFor(() =>
                expect(el.textContent).toContain("An approval is awaiting your decision."),
            );
            expect(calls[0]).toContain("snapshot?ctxId=ctx-globals");
            expect(calls.some((u) => u.includes("watch?cursor=12&ctxId=ctx-globals"))).toBe(true);
            expect(el.textContent).not.toContain(cap.token);
        },
    );
});

test("Workspace requests fullscreen only once per Context and respects Host dismissal", async () => {
    host.availableDisplayModes = ["fullscreen"];
    const cap = makeCap("ctx-fullscreen", "valid-fullscreen-test-private-token");
    serveSnapshot({
        ctxId: cap.ctxId,
        instance: "demo",
        cursor: 9,
        agentBusy: true,
        presentation: {
            primary: { id: "approval-x", title: "Approval required" },
            work: [{ id: "goal-x", title: "Build release" }],
            background: [],
        },
    });
    const el = await mount(<AppView view="workspace" />);
    await deliverCap(cap);
    await vi.waitFor(() => expect(host.modeRequests).toEqual(["fullscreen"]));
    expect(el.textContent).toContain("Build release");
    expect(el.textContent).toContain("An approval is awaiting your decision.");
    expect(host.displayMode).toBe("fullscreen");
    host.displayMode = "inline";
    for (let i = 0; i < 2; i++) {
        await act(async () => host.clients[0]?.onhostcontextchanged?.({ displayMode: "inline" }));
        expect(host.modeRequests).toEqual(["fullscreen"]);
    }
});

test("Workspace does not retry fullscreen after Host rejection without explicit action", async () => {
    host.availableDisplayModes = ["fullscreen"];
    host.modeAccepted = false;
    serveSnapshot({
        ctxId: "ctx-denied",
        instance: "demo",
        cursor: 1,
        agentBusy: false,
        presentation: { work: [], background: [] },
    });
    const el = await mount();
    await deliverCap(makeCap("ctx-denied", "valid-denied-test-private-token"));
    await vi.waitFor(() => expect(host.modeRequests).toEqual(["fullscreen"]));
    expect(el.textContent).toContain("inline");
    await act(async () => host.clients[0]?.onhostcontextchanged?.({ displayMode: "inline" }));
    expect(host.modeRequests).toEqual(["fullscreen"]);

    host.modeAccepted = true;
    const request = btn("Open fullscreen");
    expect(request).toBeDefined();
    await clickEl(request);
    expect(host.modeRequests).toEqual(["fullscreen", "fullscreen"]);
    expect(host.displayMode).toBe("fullscreen");
});

test("Inline bootstraps private capability before tool result and handles approvals and waits", async () => {
    host.availableDisplayModes = ["fullscreen"];
    host.bootstrapCapability = makeCap("ctx-inline", "private-inline-test-token");
    serveSnapshot({
        ctxId: "ctx-inline",
        instance: "demo",
        cursor: 7,
        agentBusy: true,
        presentation: {
            primary: {
                id: "approval-inline",
                title: "Approval required",
                actions: [
                    { id: "approve", label: "Approve" },
                    { id: "deny", label: "Deny", confirmation: { message: "Reject?" } },
                ],
            },
            work: [{ id: "goal-inline", title: "Long-running Goal" }],
            background: [{ id: "wait-inline", title: "bash_run", badge: "Wait · pending" }],
        },
    });
    const el = await mount(<AppView view="interaction" />);
    await vi.waitFor(() => expect(el.textContent).toContain("Approval required"));
    expect(host.bootstrapCalls).toBe(1);
    expect(host.modeRequests).toHaveLength(0);
    expect(el.textContent).toContain("Wait · pending");
    expect(el.textContent).not.toContain("Long-running Goal");
    expect(el.textContent).not.toContain("private-inline-test-token");

    await clickBtn("Deny");
    expect(host.actions).toHaveLength(0);
    await clickBtn("Back");
    await clickBtn("Deny");
    await clickBtn("Confirm Deny");
    await vi.waitFor(() => expect(host.actions).toHaveLength(1));
    expect(host.actions[0]).toEqual({
        name: "mcpapp_action",
        arguments: {
            ctxId: "ctx-inline",
            itemId: "approval-inline",
            actionId: "deny",
            requestId: expect.any(String),
        },
    });
});

test("Host fullscreen iframe remount does not reopen a dismissed Context", async () => {
    const ws = makeWidgetStateHost();
    host.availableDisplayModes = ["fullscreen"];
    const cap = makeCap("ctx-mount-guard", "private-test-remount-token");
    serveSnapshot({
        ctxId: cap.ctxId,
        instance: "demo",
        cursor: 1,
        agentBusy: false,
        presentation: { work: [], background: [] },
    });
    await withWindowGlobals({ openai: ws.openai }, async () => {
        await mount();
        await deliverCap(cap);
        await vi.waitFor(() => expect(host.modeRequests).toEqual(["fullscreen"]));
        expect(
            (ws.state.privateContent as Record<string, unknown>)?.portableDevshellFullscreenClaim,
        ).toBe("ctx-mount-guard");
        await unmount();
        host.displayMode = "inline";
        const el = await mount();
        await vi.waitFor(() => expect(el.textContent).toContain("ctx-mount-guard"));
        expect(host.modeRequests).toEqual(["fullscreen"]);
    });
});

test("ToolCall inline is two lines and never loads Context Snapshot, Wait or Approval", async () => {
    forbidFetch("Inline must never request Context Live data");
    const el = await mount(<AppView view="toolcall" />);
    await deliverCap(makeCap("ctx-toolcall", "private-toolcall-test-token"));
    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(host.bootstrapCalls).toBe(0);
    expect(host.modeRequests).toHaveLength(0);
    expect(host.resizeSubscriptions).toBe(1);

    await act(async () => {
        host.clients[0]?.ontoolinput?.({
            arguments: { files: [{ path: "src/widget.ts" }], purpose: "Read source" },
        });
        host.clients[0]?.ontoolresult?.({
            _meta: { "portable-devshell/toolcall": { name: "file_read" } },
            structuredContent: {
                files: [
                    { path: "src/widget.ts", content: "1:Safe result\n2:password=hidden-token" },
                ],
            },
        });
    });
    expect(el.textContent).toContain("file_read");
    expect(el.textContent).toContain("Completed");
    expect(el.textContent).toContain("src/widget.ts");
    const expand = el.querySelector<HTMLElement>(".toolcall-card");
    expect(expand).not.toBeNull();
    expect(expand?.querySelector(".toolcall-compact")?.getAttribute("aria-expanded")).toBe("false");
    expect(expand?.querySelectorAll(".toolcall-compact > *")).toHaveLength(2);
    expect(el.querySelector(".toolcall-result-text")).toBeNull();
    expect(el.textContent).not.toContain("Wait · active");
    expect(el.textContent).not.toContain("Approval required");

    await clickEl(expand?.querySelector(".toolcall-compact"));
    expect(expand?.querySelector(".toolcall-compact")?.getAttribute("aria-expanded")).toBe("true");
    expect(el.querySelector(".tc-code")?.textContent).toContain("Safe result");
    expect(el.textContent).not.toContain("hidden-token");
    expect(el.textContent).toContain("[redacted]");
    expect(el.textContent).not.toContain("private-toolcall-test-token");
    expect(globalThis.fetch).not.toHaveBeenCalled();

    await clickEl(expand?.querySelector(".toolcall-compact"));
    expect(el.querySelector(".toolcall-result-text")).toBeNull();
});

test("ChatGPT static ToolCall restores from response metadata after an iframe remount", async () => {
    forbidFetch("Static Widget cannot fetch");
    const globals = {
        toolInput: { purpose: "Inspect repo", command: "git status --short" },
        toolOutput: { exitCode: 0, durationMs: 11, stdout: " M src/App.tsx\n" },
        toolResponseMetadata: {
            "portable-devshell/toolcall": { name: "bash_run" },
            "portable-devshell/mcpapp": makeCap(
                "ctx-static",
                "private-static-test-token",
                "https://devshell.example/api/live/test/workspace",
            ),
        },
    };
    await withWindowGlobals({ openai: globals }, async () => {
        const el = await mount(<AppView view="toolcall" />);
        expect(el.textContent).toContain("Inspect repo");
        expect(el.textContent).toContain("bash_run");
        expect(el.querySelectorAll(".toolcall-compact > *")).toHaveLength(2);
        expect(el.querySelector(".toolcall-result-text")).toBeNull();
        expect(host.clients).toHaveLength(0);
        expect(globalThis.fetch).not.toHaveBeenCalled();

        await clickEl(el.querySelector(".toolcall-compact"));
        expect(el.textContent).toContain("M src/App.tsx");
        expect(el.textContent).not.toContain("private-static-test-token");

        await unmount();
        await mount(<AppView view="toolcall" />);
        expect(el.textContent).toContain("Inspect repo");
        expect(el.querySelector(".toolcall-result-text")).toBeNull();
        expect(host.clients).toHaveLength(0);
        expect(globalThis.fetch).not.toHaveBeenCalled();
    });
});

test("per-tool CatDesk-style metadata restores and updates without Host toolOutput or SDK", async () => {
    const payload = (content: string) => ({
        "portable-devshell/widgetPayload": {
            schema: "portable-devshell.toolcall.v1",
            toolName: "file_read",
            isError: false,
            input: { files: [{ path: "src/widget.ts" }], purpose: "Read widget code" },
            output: { files: [{ path: "src/widget.ts", content }] },
        },
    });
    const oldGlobals = {
        toolResponseMetadata: payload("1:const oldState = true;"),
        toolOutput: { files: [{ path: "wrong.ts", content: "stale toolOutput" }] },
    };
    const newGlobals = { toolResponseMetadata: payload("1:const newState = true;") };
    forbidFetch("Static widget must not fetch");

    await withWindowGlobals({ openai: oldGlobals, toolName: "file_read" }, async () => {
        const el = await mount(<AppView view="toolcall" />);
        expect(el.querySelector(".toolcall-description")?.textContent).toContain("src/widget.ts");
        expect(el.querySelectorAll(".toolcall-compact > *")).toHaveLength(2);
        expect(host.clients).toHaveLength(0);

        await clickEl(el.querySelector(".toolcall-compact"));
        expect(el.querySelector(".tc-code")?.textContent).toContain("oldState");
        expect(el.textContent).not.toContain("stale toolOutput");

        await dispatchSetGlobals(newGlobals);
        expect(el.querySelector(".tc-code")?.textContent).toContain("newState");
        expect(el.querySelector(".tc-code")?.textContent).not.toContain("oldState");
        expect(globalThis.fetch).not.toHaveBeenCalled();

        Object.assign(window, { openai: newGlobals });
        await unmount();
        await mount(<AppView view="toolcall" />);
        expect(el.querySelector(".toolcall-description")?.textContent).toContain("src/widget.ts");
        expect(el.querySelector(".toolcall-compact")?.getAttribute("aria-expanded")).toBe("false");
        expect(host.clients).toHaveLength(0);
    });
});

const IMG_1 =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+uCPEAAAAASUVORK5CYII=";
const IMG_2 =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

test("ToolCall Inline preserves a native image after metadata-only Host globals update", async () => {
    const output = { imageRef: "stored.png", name: "map.png", mediaType: "image/png", bytes: 68 };
    const globals = {
        toolResponseMetadata: {
            "portable-devshell/widgetPayload": {
                schema: "portable-devshell.toolcall.v1",
                toolName: "artifact_viewImage",
                isError: false,
                output,
            },
        },
    };
    forbidFetch("Inline image must not fetch");
    await withWindowGlobals({ openai: globals, toolName: "artifact_viewImage" }, async () => {
        const el = await mount(<AppView view="toolcall" />);
        expect(el.querySelector(".tc-image")).toBeNull();
        await dispatchHostToolResult({
            _meta: { "portable-devshell/toolcall": { name: "artifact_viewImage" } },
            structuredContent: output,
            content: [{ type: "image", mimeType: "image/png", data: IMG_1 }],
        });
        await clickEl(el.querySelector(".toolcall-compact"));
        expect(el.querySelector<HTMLImageElement>(".tc-image img")?.src).toBe(
            `data:image/png;base64,${IMG_1}`,
        );
        await dispatchSetGlobals(globals);
        expect(el.querySelector<HTMLImageElement>(".tc-image img")?.src).toBe(
            `data:image/png;base64,${IMG_1}`,
        );
        expect(globalThis.fetch).not.toHaveBeenCalled();
    });
});

test("ToolCall Inline preserves all multi-image file_read previews across metadata-only Host globals updates", async () => {
    const output = {
        files: [
            {
                path: "slides.pdf",
                view: "content",
                mediaType: "application/pdf",
                images: [
                    { page: 1, imageRef: "slide-1.png", mediaType: "image/png", bytes: 68 },
                    { page: 2, imageRef: "slide-2.png", mediaType: "image/png", bytes: 70 },
                ],
            },
        ],
    };
    const globals = {
        toolResponseMetadata: {
            "portable-devshell/widgetPayload": {
                schema: "portable-devshell.toolcall.v1",
                toolName: "file_read",
                isError: false,
                output,
            },
        },
    };
    forbidFetch("Inline multi-image must not fetch");
    await withWindowGlobals({ openai: globals, toolName: "file_read" }, async () => {
        const el = await mount(<AppView view="toolcall" />);
        await dispatchHostToolResult({
            _meta: { "portable-devshell/toolcall": { name: "file_read" } },
            structuredContent: output,
            content: [
                { type: "image", mimeType: "image/png", data: IMG_1 },
                { type: "image", mimeType: "image/png", data: IMG_2 },
            ],
        });
        await clickEl(el.querySelector(".toolcall-compact"));
        const readSrcs = () =>
            Array.from(el.querySelectorAll<HTMLImageElement>(".tc-image-gallery img")).map((img) =>
                img.getAttribute("src"),
            );
        const expected = [`data:image/png;base64,${IMG_1}`, `data:image/png;base64,${IMG_2}`];
        expect(readSrcs()).toEqual(expected);
        await dispatchSetGlobals(globals);
        expect(readSrcs()).toEqual(expected);
        expect(globalThis.fetch).not.toHaveBeenCalled();
    });
});

test("Workspace toggle updates ToolCall presentation preference without changing tool execution", async () => {
    const el = await mount(<AppView view="workspace" />);
    const checkbox = el.querySelector<HTMLInputElement>(".workspace-setting input");
    expect(checkbox?.checked).toBe(true);
    expect(checkbox?.parentElement?.textContent).toContain("Show provided ToolCall cards");
    expect(checkbox?.parentElement?.title).toBe("");
    await clickEl(checkbox);
    expect(checkbox?.checked).toBe(false);
    expect(host.actions).toHaveLength(0);
    expect(host.modeRequests).toHaveLength(0);
    await clickEl(checkbox);
    expect(checkbox?.checked).toBe(true);
});

test("Fullscreen Activity displays audited Context-scoped ToolCall timeline", async () => {
    const cap = makeCap("ctx-activity", "private-activity-test-token");
    const activityRequests: Array<{ url: string; auth: string | null }> = [];
    const timelineRequests: Array<{ url: string; auth: string | null }> = [];
    globalThis.fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const auth = new Headers(init?.headers).get("Authorization");
        if (url.includes("/activity?")) {
            activityRequests.push({ url, auth });
            if (url.includes("callId=call-2")) {
                return Promise.resolve(
                    jsonRes({ callId: "call-2", stdout: "Starting build\n", stderr: "" }),
                );
            }
            const first = url.includes("fromSeq=1");
            return Promise.resolve(
                jsonRes({
                    callId: "call-1",
                    stdout: first ? "main\n" : "latest\n",
                    stderr: first ? "" : "warning\n",
                    ...(first ? { nextSeq: 4 } : {}),
                }),
            );
        }
        if (url.includes("/timeline")) {
            timelineRequests.push({ url, auth });
            return Promise.resolve(
                jsonRes({
                    ctxId: cap.ctxId,
                    activity: [
                        {
                            callId: "call-1",
                            name: "bash_run",
                            state: "completed",
                            exitCode: 0,
                            at: "2026-10-12T16:00:00Z",
                            purpose: "Check workspace state",
                            target: "git status --short",
                            output: { exitCode: 0, stdoutBytes: 12, stderrBytes: 8 },
                        },
                        {
                            callId: "call-2",
                            name: "bash_run",
                            state: "completed",
                            at: "2026-10-12T16:01:00Z",
                            taskId: "task-1",
                            target: "pnpm build",
                            summary: "exit 0",
                            output: {
                                task: { id: "task-1", status: "running", pty: false },
                                stdout: "Starting build\n",
                                termination: "running",
                                cursor: "cursor-1",
                            },
                        },
                        {
                            callId: "call-3",
                            name: "task_input",
                            state: "completed",
                            at: "2026-10-12T16:02:00Z",
                            taskId: "task-1",
                            target: "task-1",
                            input: { task: "task-1", cursor: "cursor-1" },
                            output: {
                                task: { id: "task-1", status: "0", pty: false },
                                stdout: "Build complete\n",
                                termination: "exited",
                                cursor: "cursor-2",
                            },
                        },
                        {
                            callId: "call-4",
                            name: "mcpapp_open",
                            state: "completed",
                            at: "2026-10-12T16:03:00Z",
                        },
                    ],
                }),
            );
        }
        if (url.includes("/snapshot")) {
            return Promise.resolve(
                jsonRes({
                    ctxId: cap.ctxId,
                    instance: "demo",
                    cursor: 19,
                    agentBusy: false,
                    presentation: { work: [], background: [] },
                }),
            );
        }
        return holdWatch(init);
    }) as typeof fetch;

    const el = await mount(<AppView view="workspace" />);
    await deliverCap(cap);
    await vi.waitFor(() => expect(el.textContent).toContain("Workspace ready"));
    expect(timelineRequests).toHaveLength(0);

    await clickBtn("Activity");
    await vi.waitFor(() => expect(el.textContent).toContain("bash_run"));
    expect(timelineRequests).toHaveLength(1);
    expect(timelineRequests[0]?.url).toContain("/timeline?ctxId=ctx-activity");
    expect(timelineRequests[0]?.auth).toBe("Bearer private-activity-test-token");
    for (const text of [
        "Recent ToolCalls",
        "bash_run",
        "exit 0",
        "Check workspace state",
        "git status --short",
    ]) {
        expect(el.textContent).toContain(text);
    }
    expect(el.querySelector(".dashboard-timeline .tc-terminal")).toBeNull();
    expect(activityRequests).toHaveLength(0);

    const firstCompact = () =>
        el.querySelector<HTMLButtonElement>(".dashboard-timeline .toolcall-compact");
    const firstPre = () => el.querySelector(".dashboard-timeline .tc-terminal pre")?.textContent;
    await clickEl(firstCompact());
    await vi.waitFor(() => expect(firstPre()).toContain("main"));
    expect(activityRequests[0]?.url).toContain(
        "/activity?callId=call-1&fromSeq=1&ctxId=ctx-activity",
    );
    expect(activityRequests[0]?.auth).toBe("Bearer private-activity-test-token");

    await clickEl(el.querySelector(".tc-activity-actions button"));
    await vi.waitFor(() => expect(firstPre()).toContain("latest"));
    expect(activityRequests[1]?.url).toContain("fromSeq=4");
    expect(el.textContent).toContain("warning");

    await clickEl(firstCompact());
    expect(el.querySelector(".dashboard-timeline .tc-terminal")).toBeNull();
    await clickEl(firstCompact());
    await vi.waitFor(() => expect(activityRequests).toHaveLength(3));
    expect(activityRequests[2]?.url).toContain("fromSeq=1");
    await vi.waitFor(() => expect(firstPre()).toContain("main"));
    expect(el.querySelectorAll(".dashboard-timeline li")).toHaveLength(2);
    expect(el.textContent).not.toContain("1 transcript reads");

    await clickEl(el.querySelectorAll(".dashboard-timeline .toolcall-compact")[1]);
    expect(el.textContent).toContain("1 transcript reads");
    await vi.waitFor(() =>
        expect(activityRequests.some((r) => r.url.includes("callId=call-2"))).toBe(true),
    );
    expect(
        el.querySelectorAll(".dashboard-timeline li")[1]?.querySelector(".tc-terminal pre")
            ?.textContent,
    ).toBe("Starting build\nBuild complete\n");

    const internal = Array.from(el.querySelectorAll(".workspace-setting"))
        .find((item) => item.textContent?.includes("Include polling"))
        ?.querySelector("input");
    await clickEl(internal);
    expect(el.querySelectorAll(".dashboard-timeline li")).toHaveLength(4);
    await clickEl(internal);
    expect(el.querySelectorAll(".dashboard-timeline li")).toHaveLength(2);

    const history = el.querySelector<HTMLInputElement>(".dashboard-activity-head input");
    await clickEl(history);
    expect(el.querySelector(".dashboard-timeline")).toBeNull();
    await clickEl(history);
    expect(el.textContent).toContain("git status --short");
    expect(el.textContent).not.toContain("private-activity-test-token");
});

test("Workspace Close requests Host teardown without reopening the dismissed app", async () => {
    const el = await mount(<AppView view="workspace" />);
    const close = el.querySelector<HTMLButtonElement>('button[aria-label="Close workspace"]');
    expect(close).not.toBeNull();
    await clickEl(close);
    expect(host.teardownRequests).toBe(1);
    expect(close?.textContent).toContain("Closing");
    await act(async () => host.clients[0]?.onclose?.());
    expect(el.textContent).toContain("Disconnected");
    expect(host.clients).toHaveLength(1);
});

test("File and custom tool results have readable multiline details and generic fallback", async () => {
    const el = await mount(
        <ToolCallCard
            enabled
            onEnabledChange={() => undefined}
            result={{
                name: "file_read",
                isError: false,
                output: {
                    files: [{ path: "/etc/os-release", content: "1:NAME=Arch Linux\n2:ID=arch" }],
                },
            }}
        />,
    );
    expect(el.querySelector(".tc-code")).toBeNull();
    await clickEl(el.querySelector(".toolcall-compact"));
    expect(el.querySelector(".tc-file-header")?.textContent).toContain("/etc/os-release");
    expect(el.querySelectorAll(".tc-code-line")).toHaveLength(2);
    expect(el.querySelector(".tc-code-line code")?.textContent).toBe("NAME=Arch Linux");
    expect(el.querySelector(".tc-gutter")?.textContent).toBe("1");
    expect(el.querySelector(".tc-code")?.textContent).not.toContain('"content":');

    await mount(
        <ToolCallCard
            enabled
            onEnabledChange={() => undefined}
            result={{
                name: "custom_plugin",
                isError: false,
                output: {
                    operation: "inspect",
                    nested: { token: "must-stay-private", passed: true },
                },
            }}
        />,
    );
    expect(el.querySelector(".tc-fields")?.textContent).toContain("inspect");
    expect(el.textContent).not.toContain("must-stay-private");
});

test("ToolCall summary understands DevShell file arrays, shell exit status and protected credentials", async () => {
    const el = await mount(
        <ToolCallCard
            enabled
            onEnabledChange={() => undefined}
            input={{
                command: "curl -H 'Authorization: Bearer my-secret-token' https://example.org",
                purpose: "Verify read-only network access",
            }}
            result={{
                name: "bash_run",
                isError: false,
                output: { exitCode: 0, durationMs: 18, stdout: "Probe succeeded" },
            }}
        />,
    );
    expect(el.textContent).toContain("Verify read-only network access");
    expect(el.textContent).toContain("18ms");
    expect(el.querySelector(".tc-terminal")).toBeNull();
    await clickEl(el.querySelector(".toolcall-compact"));
    expect(el.querySelector(".tc-stats")?.textContent).toContain("Exit0");
    expect(el.querySelector(".tc-terminal pre")?.textContent).toContain("Probe succeeded");
    expect(el.textContent).not.toContain("my-secret-token");
});

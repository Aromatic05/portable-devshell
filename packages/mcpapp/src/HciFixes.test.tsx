import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, test, vi } from "vitest";

import { McpAppReadError, readMcpAppSnapshot } from "./Connection.js";
import {
    clearMcpAppSession,
    hasMcpAppFullscreenClaim,
    restoreMcpAppSession,
    saveMcpAppFullscreenClaim,
    saveMcpAppSession,
    type McpAppSession,
} from "./Session.js";
import { ToolCallInline } from "./ToolCallInline.js";
import { WorkspaceDashboard } from "./Workspace.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | undefined;
let container: HTMLDivElement | undefined;
const originalFetch = globalThis.fetch;

const makeSession = (ctxId: string, token = "tok-1234567890abcdef"): McpAppSession => ({
    ctxId,
    liveBaseUrl: "https://devshell.example/live",
    token,
});
const makeSnapshot = (ctxId: string) => ({
    agentBusy: false,
    ctxId,
    cursor: 1,
    instance: "local-pc",
    presentation: { background: [], work: [] },
});
const jsonResponse = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status });
const mount = async (element: React.ReactElement) => {
    if (!container) {
        container = document.createElement("div");
        document.body.append(container);
        root = createRoot(container);
    }
    await act(async () => {
        root?.render(element);
    });
    return container;
};
const findButton = (label: string) =>
    Array.from(container!.querySelectorAll("button")).find((b) => b.textContent === label);
const clickEl = async (el: HTMLElement | null | undefined) => {
    await act(async () => {
        el?.click();
    });
};
const dispatchWidgetResult = async (payload: Record<string, unknown>) => {
    await act(async () => {
        window.dispatchEvent(
            new MessageEvent("message", {
                data: {
                    method: "ui/notifications/tool-result",
                    params: {
                        result: {
                            _meta: {
                                "portable-devshell/widgetPayload": {
                                    isError: false,
                                    schema: "portable-devshell.toolcall.v1",
                                    ...payload,
                                },
                            },
                        },
                    },
                },
                source: window.parent,
            }),
        );
    });
};

afterEach(async () => {
    if (root) {
        await act(async () => {
            root?.unmount();
        });
    }
    container?.remove();
    root = undefined;
    container = undefined;
    globalThis.fetch = originalFetch;
    document.documentElement.removeAttribute("data-tool-name");
    delete (window as Window & { openai?: unknown }).openai;
});

test("Session shadow preserves portableDevshellMcpApp when fullscreen claim is saved immediately after session", () => {
    const writes: Array<Record<string, unknown>> = [];
    (window as Window & { openai?: unknown }).openai = {
        setWidgetState: (next: Record<string, unknown>) => writes.push(next),
        widgetState: { imageIds: [], modelContent: null, privateContent: {} },
    };

    const session = makeSession("ctx-shadow-1");
    saveMcpAppSession(session);
    saveMcpAppFullscreenClaim("ctx-shadow-1");

    expect(writes).toHaveLength(2);
    expect(writes[1]?.privateContent).toEqual({
        portableDevshellFullscreenClaim: "ctx-shadow-1",
        portableDevshellMcpApp: session,
    });
    expect(hasMcpAppFullscreenClaim("ctx-shadow-1")).toBe(true);
    expect(restoreMcpAppSession()).toEqual(session);

    clearMcpAppSession();
    expect(hasMcpAppFullscreenClaim("ctx-shadow-1")).toBe(false);
    expect(restoreMcpAppSession()).toBeUndefined();
});

test("Connection maps HTTP 410 revoked live watch to McpAppReadError expired", async () => {
    globalThis.fetch = vi.fn(async () => new Response("{}", { status: 410 })) as typeof fetch;
    await expect(
        readMcpAppSnapshot(makeSession("ctx-410"), new AbortController().signal),
    ).rejects.toSatisfy(
        (error: unknown) => error instanceof McpAppReadError && error.kind === "expired",
    );
});

test("ActivityCard resets loading state when session refreshes mid-fetch and avoids duplicating task_input onto retained output", async () => {
    const abortSignals: AbortSignal[] = [];
    let activityCalls = 0;
    const timeline = [
        {
            at: "2026-01-01T00:00:01.000Z",
            callId: "call-bash-1",
            name: "bash_run",
            output: { stdoutBytes: 14, task: { id: "t-1", status: "running" } },
            state: "completed",
            target: "echo hi",
            taskId: "t-1",
        },
        {
            at: "2026-01-01T00:00:02.000Z",
            callId: "call-poll-1",
            name: "task_input",
            output: { stdout: "line-2\n", stderr: "", task: { id: "t-1", status: "completed" } },
            state: "completed",
            taskId: "t-1",
        },
    ];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("/timeline"))
            return jsonResponse({ activity: timeline, ctxId: "ctx-act" });
        if (url.includes("/activity")) {
            activityCalls += 1;
            if (init?.signal) abortSignals.push(init.signal);
            if (activityCalls === 1) {
                return await new Promise<Response>((_res, reject) => {
                    init?.signal?.addEventListener("abort", () =>
                        reject(new DOMException("Aborted", "AbortError")),
                    );
                });
            }
            return jsonResponse({ callId: "call-bash-1", stderr: "", stdout: "line-1\nline-2\n" });
        }
        return new Response("{}", { status: 404 });
    }) as typeof fetch;

    const snapshot = makeSnapshot("ctx-act");
    await mount(
        <WorkspaceDashboard
            snapshot={snapshot}
            session={makeSession("ctx-act", "tok-aaaaaaaaaaaaaaaa")}
            renderItem={() => null}
        />,
    );
    await clickEl(findButton("Activity"));
    await clickEl(container!.querySelector<HTMLButtonElement>(".toolcall-compact"));
    expect(activityCalls).toBe(1);
    expect(findButton("Retry output")).toBeUndefined();

    await mount(
        <WorkspaceDashboard
            snapshot={snapshot}
            session={makeSession("ctx-act", "tok-bbbbbbbbbbbbbbbb")}
            renderItem={() => null}
        />,
    );
    expect(abortSignals[0]?.aborted).toBe(true);

    const retryBtn = findButton("Retry output");
    expect(retryBtn?.disabled).toBe(false);
    await clickEl(retryBtn);
    expect(activityCalls).toBe(2);
    expect((container!.querySelector("pre")?.textContent ?? "").split("line-2").length - 1).toBe(1);
});

test("taskTranscript preserves repeated identical task_input chunks after retained output is consumed", async () => {
    const timeline = [
        {
            at: "2026-01-01T00:00:01.000Z",
            callId: "call-bash-repeat",
            name: "bash_run",
            output: {
                cursor: "c0",
                stderr: "",
                stdout: "start\n",
                task: { id: "t-rep", status: "running" },
            },
            state: "completed",
            target: "watch tick",
            taskId: "t-rep",
        },
        {
            at: "2026-01-01T00:00:02.000Z",
            callId: "call-poll-1",
            input: { cursor: "c0", task: "t-rep" },
            name: "task_input",
            output: {
                cursor: "c1",
                stderr: "",
                stdout: "tick\n",
                task: { id: "t-rep", status: "running" },
            },
            state: "completed",
            taskId: "t-rep",
        },
        {
            at: "2026-01-01T00:00:03.000Z",
            callId: "call-poll-2",
            input: { cursor: "c1", task: "t-rep" },
            name: "task_input",
            output: {
                cursor: "c2",
                stderr: "",
                stdout: "tick\n",
                task: { id: "t-rep", status: "completed" },
            },
            state: "completed",
            taskId: "t-rep",
        },
    ];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/timeline"))
            return jsonResponse({ activity: timeline, ctxId: "ctx-rep" });
        if (url.includes("/activity")) {
            return jsonResponse({ callId: "call-bash-repeat", stderr: "", stdout: "start\n" });
        }
        return new Response("{}", { status: 404 });
    }) as typeof fetch;

    await mount(
        <WorkspaceDashboard
            snapshot={makeSnapshot("ctx-rep")}
            session={makeSession("ctx-rep", "tok-cccccccccccccccc")}
            renderItem={() => null}
        />,
    );
    await clickEl(findButton("Activity"));
    await clickEl(container!.querySelector<HTMLButtonElement>(".toolcall-compact"));
    expect(container!.querySelector("pre")?.textContent ?? "").toBe("start\ntick\ntick\n");
});

test("ToolCallInline enforces initialName matching and extracts widgetPayload.input from postMessage", async () => {
    document.documentElement.setAttribute("data-tool-name", "bash_run");
    (window as Window & { openai?: unknown }).openai = {
        toolResponseMetadata: {
            "portable-devshell/widgetPayload": {
                input: { path: "/etc/hosts" },
                isError: false,
                output: { content: "wrong-tool" },
                schema: "portable-devshell.toolcall.v1",
                toolName: "file_read",
            },
        },
    };
    const host = await mount(<ToolCallInline />);
    expect(host.textContent).not.toContain("wrong-tool");
    expect(host.textContent).not.toContain("/etc/hosts");

    await dispatchWidgetResult({
        input: { command: "uname -a" },
        output: { exitCode: 0, stdout: "Linux devshell\n" },
        toolName: "bash_run",
    });
    expect(host.textContent).toContain("uname -a");
    await clickEl(host.querySelector<HTMLButtonElement>(".toolcall-compact"));
    expect(host.textContent).toContain("Linux devshell");

    await dispatchWidgetResult({
        input: { path: "/other" },
        output: { content: "foreign-payload" },
        toolName: "file_read",
    });
    expect(host.textContent).not.toContain("foreign-payload");
    expect(host.textContent).toContain("Linux devshell");
});

test("WorkspaceDashboard filters Activity tab items client-side", async () => {
    const timeline = [
        {
            at: "2026-01-01T00:00:01.000Z",
            callId: "call-1",
            name: "bash_run",
            state: "completed",
            target: "pnpm test",
        },
        {
            at: "2026-01-01T00:00:02.000Z",
            callId: "call-2",
            name: "file_read",
            state: "completed",
            target: "README.md",
        },
    ];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).includes("/timeline"))
            return jsonResponse({ activity: timeline, ctxId: "ctx-filter" });
        return new Response("{}", { status: 404 });
    }) as typeof fetch;

    await mount(
        <WorkspaceDashboard
            snapshot={makeSnapshot("ctx-filter")}
            session={makeSession("ctx-filter", "tok-dddddddddddddddd")}
            renderItem={() => null}
        />,
    );
    await clickEl(findButton("Activity"));
    expect(container!.textContent).toContain("pnpm test");
    expect(container!.textContent).toContain("file_read");

    const filterInput = container!.querySelector<HTMLInputElement>(
        'input[aria-label="Filter activity"]',
    )!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
        setter.call(filterInput, "readme");
        filterInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(container!.textContent).toContain("file_read");
    expect(container!.textContent).not.toContain("pnpm test");

    await act(async () => {
        setter.call(filterInput, "nomatch");
        filterInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(container!.textContent).toContain("No ToolCalls match the current filter.");
});

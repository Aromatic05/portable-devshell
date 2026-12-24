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
    // Simulate ChatGPT async setWidgetState where window.openai.widgetState stays stale synchronously
    (window as Window & { openai?: unknown }).openai = {
        setWidgetState(next: Record<string, unknown>) {
            writes.push(next);
        },
        widgetState: {
            imageIds: [],
            modelContent: null,
            privateContent: {},
        },
    };

    const session: McpAppSession = {
        ctxId: "ctx-shadow-1",
        liveBaseUrl: "https://devshell.example/live",
        token: "tok-1234567890abcdef",
    };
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
    const session: McpAppSession = {
        ctxId: "ctx-410",
        liveBaseUrl: "https://devshell.example/live",
        token: "tok-1234567890abcdef",
    };

    await expect(readMcpAppSnapshot(session, new AbortController().signal)).rejects.toSatisfy(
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
        if (url.includes("/timeline")) {
            return new Response(JSON.stringify({ activity: timeline, ctxId: "ctx-act" }), {
                status: 200,
            });
        }
        if (url.includes("/activity")) {
            activityCalls += 1;
            if (init?.signal) abortSignals.push(init.signal);
            if (activityCalls === 1) {
                // Hold forever until aborted by session refresh
                return await new Promise<Response>((_resolve, reject) => {
                    init?.signal?.addEventListener("abort", () =>
                        reject(new DOMException("Aborted", "AbortError")),
                    );
                });
            }
            return new Response(
                JSON.stringify({
                    callId: "call-bash-1",
                    stderr: "",
                    stdout: "line-1\nline-2\n",
                }),
                { status: 200 },
            );
        }
        return new Response("{}", { status: 404 });
    }) as typeof fetch;

    const snapshot = {
        agentBusy: false,
        ctxId: "ctx-act",
        cursor: 1,
        instance: "local-pc",
        presentation: { background: [], work: [] },
    };
    const session1: McpAppSession = {
        ctxId: "ctx-act",
        liveBaseUrl: "https://devshell.example/live",
        token: "tok-aaaaaaaaaaaaaaaa",
    };
    const session2: McpAppSession = {
        ctxId: "ctx-act",
        liveBaseUrl: "https://devshell.example/live",
        token: "tok-bbbbbbbbbbbbbbbb",
    };

    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
        root?.render(
            <WorkspaceDashboard snapshot={snapshot} session={session1} renderItem={() => null} />,
        );
    });

    // Switch to Activity tab
    const activityTab = Array.from(container.querySelectorAll("button")).find(
        (b) => b.textContent === "Activity",
    )!;
    await act(async () => {
        activityTab.click();
    });

    // Expand bash_run card — kicks off fetch #1 which hangs
    const summaryBtn = container.querySelector(".toolcall-compact") as HTMLButtonElement;
    await act(async () => {
        summaryBtn.click();
    });
    expect(activityCalls).toBe(1);
    expect(
        Array.from(container.querySelectorAll("button")).find(
            (b) => b.textContent === "Retry output",
        ),
    ).toBeUndefined();

    // Refresh session while fetch #1 is still in flight -> aborts fetch #1 and resets loading state
    await act(async () => {
        root?.render(
            <WorkspaceDashboard snapshot={snapshot} session={session2} renderItem={() => null} />,
        );
    });
    expect(abortSignals[0]?.aborted).toBe(true);

    // Retry output button is enabled (not stuck on Loading…) and loads authoritative retained output
    const retryBtn = Array.from(container.querySelectorAll("button")).find(
        (b) => b.textContent === "Retry output",
    );
    expect(retryBtn).toBeTruthy();
    expect(retryBtn?.disabled).toBe(false);
    await act(async () => {
        retryBtn!.click();
    });
    expect(activityCalls).toBe(2);

    // Retained output ("line-1\nline-2\n") must appear ONCE, not duplicated by task_input ("line-2\n")
    const preText = container.querySelector("pre")?.textContent ?? "";
    expect(preText.split("line-2").length - 1).toBe(1);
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
        if (url.includes("/timeline")) {
            return new Response(JSON.stringify({ activity: timeline, ctxId: "ctx-rep" }), {
                status: 200,
            });
        }
        if (url.includes("/activity")) {
            // Retained only contains the initial bash_run output ("start\n"), neither "tick\n" yet
            return new Response(
                JSON.stringify({ callId: "call-bash-repeat", stderr: "", stdout: "start\n" }),
                { status: 200 },
            );
        }
        return new Response("{}", { status: 404 });
    }) as typeof fetch;

    const snapshot = {
        agentBusy: false,
        ctxId: "ctx-rep",
        cursor: 1,
        instance: "local-pc",
        presentation: { background: [], work: [] },
    };
    const session: McpAppSession = {
        ctxId: "ctx-rep",
        liveBaseUrl: "https://devshell.example/live",
        token: "tok-cccccccccccccccc",
    };

    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
        root?.render(
            <WorkspaceDashboard snapshot={snapshot} session={session} renderItem={() => null} />,
        );
    });
    const activityTab = Array.from(container.querySelectorAll("button")).find(
        (b) => b.textContent === "Activity",
    )!;
    await act(async () => {
        activityTab.click();
    });
    await act(async () => {
        container!.querySelector<HTMLButtonElement>(".toolcall-compact")?.click();
    });

    const preText = container.querySelector("pre")?.textContent ?? "";
    expect(preText).toBe("start\ntick\ntick\n");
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

    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
        root?.render(<ToolCallInline />);
    });

    // Mismatched initial tool payload must be ignored
    expect(container.textContent).not.toContain("wrong-tool");
    expect(container.textContent).not.toContain("/etc/hosts");

    // Matching postMessage tool-result with widgetPayload.input populates both input & output
    await act(async () => {
        window.dispatchEvent(
            new MessageEvent("message", {
                data: {
                    method: "ui/notifications/tool-result",
                    params: {
                        result: {
                            _meta: {
                                "portable-devshell/widgetPayload": {
                                    input: { command: "uname -a" },
                                    isError: false,
                                    output: { exitCode: 0, stdout: "Linux devshell\n" },
                                    schema: "portable-devshell.toolcall.v1",
                                    toolName: "bash_run",
                                },
                            },
                        },
                    },
                },
                source: window.parent,
            }),
        );
    });
    expect(container.textContent).toContain("uname -a");
    await act(async () => {
        container!.querySelector<HTMLButtonElement>(".toolcall-compact")?.click();
    });
    expect(container.textContent).toContain("Linux devshell");

    // Mismatched postMessage tool-result must NOT clobber the rendered bash_run card
    await act(async () => {
        window.dispatchEvent(
            new MessageEvent("message", {
                data: {
                    method: "ui/notifications/tool-result",
                    params: {
                        result: {
                            _meta: {
                                "portable-devshell/widgetPayload": {
                                    input: { path: "/other" },
                                    isError: false,
                                    output: { content: "foreign-payload" },
                                    schema: "portable-devshell.toolcall.v1",
                                    toolName: "file_read",
                                },
                            },
                        },
                    },
                },
                source: window.parent,
            }),
        );
    });
    expect(container.textContent).not.toContain("foreign-payload");
    expect(container.textContent).toContain("Linux devshell");
});

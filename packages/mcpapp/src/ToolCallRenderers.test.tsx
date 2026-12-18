import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, test, vi } from "vitest";
import { ToolCallCard, readToolCallResult, restoreToolCallResult } from "./ToolCall.js";
import type { ToolCallResult } from "./ToolCallModel.js";
import { WorkspaceDashboard } from "./Workspace.js";
import { mcpAppToolCallWidgetPayload } from "../../mcp/src/mcpapp/WidgetPayload.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | undefined;
let container: HTMLDivElement | undefined;
const originalFetch = globalThis.fetch;

async function display(result: ToolCallResult, input?: unknown) {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
        root?.render(<ToolCallCard input={input} result={result} />);
    });
    const summary = container.querySelector<HTMLButtonElement>(".toolcall-compact");
    expect(summary?.getAttribute("aria-expanded")).toBe("false");
    expect(summary?.children).toHaveLength(2);
    expect(container.querySelector(".toolcall-expanded")).toBeNull();
    await act(async () => {
        summary?.click();
    });
    expect(summary?.getAttribute("aria-expanded")).toBe("true");
    return container;
}

afterEach(async () => {
    if (root)
        await act(async () => {
            root?.unmount();
        });
    container?.remove();
    root = undefined;
    container = undefined;
    globalThis.fetch = originalFetch;
});

test("bash_run expands as a real terminal with exit code, ANSI colors and distinct stderr", async () => {
    const view = await display(
        {
            name: "bash_run",
            isError: false,
            output: {
                exitCode: 0,
                durationMs: 15,
                stdout: "\u001b[32mready\u001b[0m\n",
                stderr: "warning\n",
            },
        },
        { command: "git status --short", cwd: "./src" },
    );
    expect(view.querySelectorAll(".tc-terminal")).toHaveLength(2);
    expect(view.querySelector(".tc-command")?.textContent).toContain("git status --short");
    expect(view.querySelector(".tc-stats")?.textContent).toContain("Exit0");
    expect(view.querySelector('[data-ansi="32"]')?.textContent).toBe("ready");
    expect(view.querySelectorAll(".tc-terminal-heading")[1]?.textContent).toBe("stderr");
    expect(view.querySelector(".toolcall-result-text")).toBeNull();
});

test("Activity displays every loaded terminal character while ordinary Inline remains compact", async () => {
    const fullOutput = "BEGIN\n" + "x".repeat(25_000) + "\nEND";
    let view = await display({
        name: "bash_run",
        isError: false,
        output: { stdout: fullOutput, activityRetained: true },
    });
    expect(view.querySelector(".tc-terminal pre")?.textContent).toBe(fullOutput);
    expect(view.textContent).not.toContain("Showing recent output only");
    await act(async () => {
        root?.unmount();
        root = undefined;
    });
    container?.remove();
    view = await display({ name: "bash_run", isError: false, output: { stdout: fullOutput } });
    expect(view.querySelector(".tc-terminal pre")?.textContent).not.toContain("BEGIN");
    expect(view.querySelector(".tc-terminal pre")?.textContent).toContain("END");
    expect(view.textContent).toContain("Showing recent output only");
});

test("file_read displays numbered code, supports metadata, and does not JSON-escape content", async () => {
    const view = await display(
        {
            name: "file_read",
            isError: false,
            output: {
                files: [
                    {
                        path: "./src/App.ts",
                        view: "content",
                        content: "9:const state = true;\n10:export default state;",
                        nextSelector: "opaque-selector",
                    },
                    { path: "./missing.txt", view: "metadata", metadata: { exists: false } },
                ],
            },
        },
        { files: [{ path: "./src/App.ts" }, { path: "./missing.txt" }] },
    );
    expect(view.querySelectorAll(".tc-file")).toHaveLength(2);
    expect(view.querySelectorAll(".tc-gutter")[0]?.textContent).toBe("9");
    expect(view.querySelector(".tc-syntax-keyword")?.textContent).toBe("const");
    expect(view.querySelector(".tc-fields")?.textContent).toContain("existsfalse");
    expect(view.textContent).not.toContain('"files":');
    expect(view.textContent).toContain("More lines available");
    expect(view.textContent).not.toContain("next selector");
    expect(view.querySelector(".tc-view button")).toBeNull();
});

test("file_grep highlights matching lines while file_glob creates a navigable file tree", async () => {
    let view = await display(
        {
            name: "file_grep",
            isError: false,
            output: {
                files: [
                    {
                        path: "./src/app.ts",
                        content: "*14:needle here\n 15:context",
                        truncated: true,
                        nextLine: 18,
                    },
                ],
                nextCursor: "opaque-pagination-cursor",
            },
        },
        { pattern: "needle", paths: ["./src"], syntax: "literal" },
    );
    expect(view.querySelector(".tc-code-line[data-match='true'] mark")?.textContent).toBe("needle");
    expect(view.textContent).toContain("More matches after line 18");
    expect(view.textContent).toContain("More files exist.");
    expect(view.textContent).not.toContain("using its cursor");
    expect(view.querySelector(".tc-view button")).toBeNull();
    await act(async () => {
        root?.unmount();
        root = undefined;
    });
    container?.remove();
    view = await display(
        {
            name: "file_glob",
            isError: false,
            output: {
                entries: [
                    { path: "./src/app.ts", type: "file" },
                    { path: "./src/utils.ts", type: "file" },
                    { path: "./docs", type: "directory" },
                ],
            },
        },
        { patterns: ["src/**/*.ts"] },
    );
    expect(view.querySelector(".tc-tree summary")?.textContent).toContain("src");
    expect(view.querySelector(".tc-tree-file")?.textContent).toContain("app.ts");
    expect(view.querySelectorAll(".tc-tree li").length).toBeGreaterThanOrEqual(3);
});

test("file_edit shows actual diff lines and partial-failure status without manufacturing missing diffs", async () => {
    const view = await display({
        name: "file_edit",
        isError: false,
        output: {
            operations: [
                {
                    action: "patch",
                    path: "./src/app.ts",
                    status: "applied",
                    addedLines: 1,
                    removedLines: 1,
                    diff: "@@\n-old\n+new\n",
                },
                {
                    action: "move",
                    path: "./src/other.ts",
                    status: "failed",
                    error: { code: "file.revisionMismatch", message: "File changed since read" },
                },
            ],
        },
    });
    expect(view.querySelector(".toolcall-line")?.textContent).toContain("Partial failure");
    expect(view.querySelector(".tc-diff-line[data-kind='added']")?.textContent).toContain("+new");
    expect(view.querySelector(".tc-diff-line[data-kind='removed']")?.textContent).toContain("-old");
    expect(view.textContent).toContain("File changed since read");
    expect(view.querySelectorAll(".tc-edit-operation")).toHaveLength(2);
});

test("file_edit failure in operation 41 survives server preview and UI truncation", async () => {
    const payload = mcpAppToolCallWidgetPayload(
        "file_edit",
        undefined,
        {
            operations: [
                ...Array.from({ length: 40 }, (_, index) => ({
                    path: `ok-${index}.ts`,
                    status: "applied",
                })),
                { path: "failed.ts", status: "failed", error: { message: "Revision mismatch" } },
            ],
        },
        false,
    );
    const restored = restoreToolCallResult({
        toolResponseMetadata: { "portable-devshell/widgetPayload": payload },
    });
    const view = await display(restored!);
    expect(view.querySelector(".toolcall-line")?.textContent).toContain("Partial failure");
    expect(view.querySelector(".toolcall-description")?.textContent).toContain(
        "41 file operations",
    );
    expect(view.textContent).toContain("1 of 41 operations failed");
    expect(view.textContent).toContain("failed.ts: Revision mismatch");
    expect(view.textContent).toContain("Showing 25 of 41 operations; 16 omitted");
    expect(view.querySelectorAll(".tc-edit-operation")).toHaveLength(25);
});

test("bash_run, task_input, task_inspect and task_manage render the unified process result contract", async () => {
    let view = await display(
        {
            name: "bash_run",
            isError: false,
            output: {
                task: { id: "process-17", status: "running", pty: true },
                stdout: "building...\n",
                stderr: "",
                termination: "running",
                waitReason: "timeout",
                waitMs: 250,
            },
        },
        { command: "pnpm build", waitMs: 250, pty: true },
    );
    expect(view.querySelector(".toolcall-line")?.textContent).toContain("Running");
    expect(view.querySelector(".tc-terminal pre")?.textContent).toContain("building...");
    expect(view.textContent).toContain("running");
    await act(async () => {
        root?.unmount();
        root = undefined;
    });
    container?.remove();
    view = await display(
        {
            name: "task_input",
            isError: false,
            output: {
                task: { id: "process-17", status: "0", pty: true },
                stdout: "done\n",
                stderr: "",
                exitCode: 0,
                cursor: "cursor-2",
                waitReason: "terminal",
                waitMs: 1000,
                termination: "exited",
            },
        },
        { task: "process-17", input: "hello\r", cursor: "cursor-1" },
    );
    expect(view.querySelector(".tc-info")?.textContent).toContain("process-17");
    expect(view.querySelector(".tc-terminal pre")?.textContent).toContain("done");
    expect(view.querySelector(".tc-stats")?.textContent).toContain("Exit0");
    await act(async () => {
        root?.unmount();
        root = undefined;
    });
    container?.remove();
    view = await display(
        {
            name: "task_inspect",
            isError: false,
            output: {
                task: "process-17",
                state: "running",
                humanControl: false,
                seq: 1,
                rows: 24,
                cols: 80,
                cursorRow: 1,
                cursorCol: 1,
                alternateScreen: false,
                text: "$ vim main.rs\n-- INSERT --",
            },
        },
        { task: "process-17" },
    );
    expect(view.querySelector(".tc-terminal pre")?.textContent).toContain("INSERT");
    expect(view.textContent).toContain("Terminal snapshot");
    expect(view.textContent).toContain("80×24");
    await act(async () => {
        root?.unmount();
        root = undefined;
    });
    container?.remove();
    view = await display(
        {
            name: "task_manage",
            isError: false,
            output: {
                tasks: [
                    {
                        id: "process-17",
                        kind: "terminal",
                        persistent: true,
                        pty: true,
                        state: "running",
                        name: "dev-shell",
                        cwd: "/workspace",
                        humanControl: true,
                        createdAtMs: 1234,
                    },
                ],
            },
        },
        { command: "list" },
    );
    expect(view.textContent).toContain("dev-shell (process-17)");
    expect(view.textContent).toContain("human control");
});

test("task_manage close renders running as a pending termination request", async () => {
    const view = await display({
        name: "task_manage",
        isError: false,
        output: {
            taskId: "process-17",
            killRequested: true,
            state: "running",
        },
    });
    expect(view.querySelector(".toolcall-description")?.textContent).toBe(
        "Termination requested · process-17",
    );
    expect(view.querySelector(".tc-info")?.textContent).toBe(
        "Termination requested for task process-17; it is still running. Poll for the final state.",
    );
    expect(view.textContent).not.toMatch(/Closed task|task process-17 ended/iu);
});

test("task_manage close reports that the task ended when exit was observed", async () => {
    const view = await display(
        {
            name: "task_manage",
            isError: false,
            output: {
                taskId: "process-17",
                killRequested: true,
                state: "exited",
            },
        },
        { command: "close", task: "process-17" },
    );
    expect(view.querySelector(".tc-info")?.textContent).toBe(
        "Task process-17 ended (state: exited).",
    );
    expect(view.textContent).not.toContain("Poll for the final state");
});

test("artifact_viewImage renders the standard MCP mimeType image without copying it into widget metadata", async () => {
    const imageData =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+uCPEAAAAASUVORK5CYII=";
    const widget = {
        schema: "portable-devshell.toolcall.v1",
        toolName: "artifact_viewImage",
        isError: false,
        output: { name: "icon.png", mediaType: "image/png", bytes: 68 },
    };
    const native = {
        _meta: {
            "portable-devshell/toolcall": { name: "artifact_viewImage" },
            "portable-devshell/widgetPayload": widget,
        },
        structuredContent: { name: "icon.png", mediaType: "image/png", bytes: 68 },
        content: [{ type: "image", mimeType: "image/png", data: imageData }],
    };
    const result = readToolCallResult(native);
    expect(result?.image?.src).toContain("data:image/png;base64,");
    expect(
        restoreToolCallResult({
            toolResponseMetadata: {
                ...native._meta,
                mcp_tool_result: native,
            },
        })?.image?.src,
    ).toContain(imageData);
    const view = await display(result!);
    expect(view.querySelector("img")?.getAttribute("src")).toContain(imageData);
    expect(view.querySelector("figcaption")?.textContent).toBe("icon.png");
});

test("file_read renders image preview once for the first image file and supports notebook content plus image", async () => {
    const imageData =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+uCPEAAAAASUVORK5CYII=";
    const batchView = await display({
        name: "file_read",
        isError: false,
        image: { src: `data:image/png;base64,${imageData}`, mediaType: "image/png" },
        output: {
            files: [
                {
                    path: "first.png",
                    view: "image",
                    mediaType: "image/png",
                    images: [{ mediaType: "image/png", width: 10, height: 10, bytes: 68 }],
                },
                {
                    path: "second.png",
                    view: "image",
                    mediaType: "image/png",
                    images: [{ mediaType: "image/png", width: 20, height: 20, bytes: 120 }],
                },
            ],
        },
    });
    const imgs = batchView.querySelectorAll("img");
    expect(imgs).toHaveLength(1);
    expect(imgs[0]?.getAttribute("alt")).toBe("first.png");

    const nbView = await display({
        name: "file_read",
        isError: false,
        image: { src: `data:image/png;base64,${imageData}`, mediaType: "image/png" },
        output: {
            files: [
                {
                    path: "analysis.ipynb",
                    view: "content",
                    mediaType: "application/x-ipynb+json",
                    content: "1:## Cell 1 (code)",
                    images: [{ mediaType: "image/png", width: 40, height: 30, bytes: 68 }],
                },
            ],
        },
    });
    expect(nbView.querySelectorAll("img")).toHaveLength(1);
    expect(nbView.textContent).toContain("Cell 1 (code)");
});

test("file_read extracts and renders all live ImageContent blocks across PDF pages and multi-file batches without duplicates", async () => {
    const img1 =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+uCPEAAAAASUVORK5CYII=";
    const img2 =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const img3 = "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";

    const pdfNative = {
        _meta: {
            "portable-devshell/toolcall": { name: "file_read" },
            "portable-devshell/widgetPayload": {
                schema: "portable-devshell.toolcall.v1",
                toolName: "file_read",
                isError: false,
                output: {
                    files: [
                        {
                            path: "report.pdf",
                            view: "content",
                            mediaType: "application/pdf",
                            images: [
                                {
                                    page: 1,
                                    mediaType: "image/png",
                                    width: 800,
                                    height: 1000,
                                    bytes: 68,
                                },
                                {
                                    page: 2,
                                    mediaType: "image/png",
                                    width: 800,
                                    height: 1000,
                                    bytes: 70,
                                },
                                {
                                    page: 3,
                                    mediaType: "image/gif",
                                    width: 800,
                                    height: 1000,
                                    bytes: 42,
                                },
                            ],
                        },
                    ],
                },
            },
        },
        content: [
            { type: "image", mimeType: "image/png", data: img1 },
            { type: "image", mimeType: "image/png", data: img2 },
            { type: "image", mimeType: "image/gif", data: img3 },
        ],
    };
    const pdfResult = readToolCallResult(pdfNative);
    expect(pdfResult?.images).toHaveLength(3);
    expect(pdfResult?.image?.src).toBe(`data:image/png;base64,${img1}`);
    const restoredPdf = restoreToolCallResult({
        toolResponseMetadata: { ...pdfNative._meta, mcp_tool_result: pdfNative },
    });
    expect(restoredPdf?.images?.map((item) => item.src)).toEqual([
        `data:image/png;base64,${img1}`,
        `data:image/png;base64,${img2}`,
        `data:image/gif;base64,${img3}`,
    ]);

    const pdfView = await display(pdfResult!);
    expect(pdfView.querySelector(".tc-image-gallery")).not.toBeNull();
    const pdfImgs = Array.from(pdfView.querySelectorAll<HTMLImageElement>("img"));
    expect(pdfImgs).toHaveLength(3);
    expect(pdfImgs.map((el) => el.getAttribute("src"))).toEqual([
        `data:image/png;base64,${img1}`,
        `data:image/png;base64,${img2}`,
        `data:image/gif;base64,${img3}`,
    ]);
    expect(pdfImgs.map((el) => el.getAttribute("alt"))).toEqual([
        "report.pdf · Page 1",
        "report.pdf · Page 2",
        "report.pdf · Page 3",
    ]);

    // If one image fails to render in the DOM, sibling previews still render cleanly.
    await act(async () => {
        pdfImgs[1]?.dispatchEvent(new Event("error"));
    });
    const remainingImgs = Array.from(pdfView.querySelectorAll<HTMLImageElement>("img"));
    expect(remainingImgs).toHaveLength(2);
    expect(remainingImgs.map((el) => el.getAttribute("alt"))).toEqual([
        "report.pdf · Page 1",
        "report.pdf · Page 3",
    ]);
    expect(pdfView.textContent).toContain("Image preview unavailable for report.pdf · Page 2.");

    await act(async () => {
        root?.unmount();
        root = undefined;
    });
    container?.remove();

    // Multi-file image batch: each file gets its own preview without duplicates or gallery chrome.
    const batchResult = readToolCallResult({
        _meta: { "portable-devshell/toolcall": { name: "file_read" } },
        structuredContent: {
            files: [
                {
                    path: "first.png",
                    view: "image",
                    mediaType: "image/png",
                    images: [{ mediaType: "image/png", width: 10, height: 10, bytes: 68 }],
                },
                {
                    path: "second.png",
                    view: "image",
                    mediaType: "image/png",
                    images: [{ mediaType: "image/png", width: 20, height: 20, bytes: 70 }],
                },
            ],
        },
        content: [
            { type: "image", mimeType: "image/png", data: img1 },
            { type: "image", mimeType: "image/png", data: img2 },
        ],
    });
    const batchView = await display(batchResult!);
    expect(batchView.querySelector(".tc-image-gallery")).toBeNull();
    const batchImgs = Array.from(batchView.querySelectorAll<HTMLImageElement>("img"));
    expect(batchImgs).toHaveLength(2);
    expect(batchImgs.map((el) => [el.getAttribute("alt"), el.getAttribute("src")])).toEqual([
        ["first.png", `data:image/png;base64,${img1}`],
        ["second.png", `data:image/png;base64,${img2}`],
    ]);
});

test("Activity fetches all audited file_read images independently and retries only failed previews", async () => {
    const img1 =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+uCPEAAAAASUVORK5CYII=";
    const img2 =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const img3 = "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
    let failSecond = true;
    const requestedUrls: string[] = [];
    const activityEntry = {
        callId: "read-pdf-1",
        name: "file_read",
        state: "completed",
        at: "2026-10-14T07:08:36Z",
        output: {
            files: [
                {
                    path: "slides.pdf",
                    view: "content",
                    mediaType: "application/pdf",
                    images: [
                        { page: 1, imageRef: "ref-1.png", mediaType: "image/png", bytes: 68 },
                        { page: 2, imageRef: "ref-2.png", mediaType: "image/png", bytes: 70 },
                        { page: 3, imageRef: "ref-3.gif", mediaType: "image/gif", bytes: 42 },
                    ],
                },
            ],
        },
    };
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        requestedUrls.push(url);
        if (url.includes("/timeline")) {
            return new Response(JSON.stringify({ ctxId: "ctx-multi", activity: [activityEntry] }), {
                status: 200,
            });
        }
        const parsed = new URL(url);
        const ref = parsed.searchParams.get("imageRef");
        if (ref === "ref-1.png") {
            return new Response(
                JSON.stringify({
                    imageRef: "ref-1.png",
                    mediaType: "image/png",
                    encoding: "base64",
                    bytes: 68,
                    content: img1,
                }),
                { status: 200 },
            );
        }
        if (ref === "ref-2.png") {
            if (failSecond) {
                return new Response(JSON.stringify({ error: "missing" }), { status: 503 });
            }
            return new Response(
                JSON.stringify({
                    imageRef: "ref-2.png",
                    mediaType: "image/png",
                    encoding: "base64",
                    bytes: 70,
                    content: img2,
                }),
                { status: 200 },
            );
        }
        if (ref === "ref-3.gif") {
            return new Response(
                JSON.stringify({
                    imageRef: "ref-3.gif",
                    mediaType: "image/gif",
                    encoding: "base64",
                    bytes: 42,
                    content: img3,
                }),
                { status: 200 },
            );
        }
        return new Response("{}", { status: 404 });
    }) as typeof fetch;

    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
        root?.render(
            <WorkspaceDashboard
                renderItem={() => null}
                session={{
                    ctxId: "ctx-multi",
                    token: "private-multi-lease",
                    liveBaseUrl: "https://devshell.example/api/live/demo/workspace",
                }}
                snapshot={{
                    ctxId: "ctx-multi",
                    instance: "demo",
                    cursor: 1,
                    agentBusy: false,
                    presentation: { work: [], background: [] },
                    activity: [activityEntry],
                }}
            />,
        );
    });
    await act(async () => {
        Array.from(container!.querySelectorAll<HTMLButtonElement>(".dashboard-tabs button"))
            .find((entry) => entry.textContent === "Activity")
            ?.click();
    });
    expect(requestedUrls.filter((u) => u.includes("/image"))).toHaveLength(0);

    await act(async () => {
        container!
            .querySelector<HTMLButtonElement>(".dashboard-timeline .toolcall-compact")
            ?.click();
    });
    await vi.waitFor(() => {
        expect(container!.querySelectorAll(".tc-image-gallery img")).toHaveLength(2);
    });
    const imageUrls = requestedUrls.filter((u) => u.includes("/image"));
    expect(imageUrls).toEqual([
        "https://devshell.example/api/live/demo/workspace/image?callId=read-pdf-1&imageRef=ref-1.png&ctxId=ctx-multi",
        "https://devshell.example/api/live/demo/workspace/image?callId=read-pdf-1&imageRef=ref-2.png&ctxId=ctx-multi",
        "https://devshell.example/api/live/demo/workspace/image?callId=read-pdf-1&imageRef=ref-3.gif&ctxId=ctx-multi",
    ]);
    const loadedSrcs = Array.from(
        container!.querySelectorAll<HTMLImageElement>(".tc-image-gallery img"),
    ).map((img) => img.getAttribute("src"));
    expect(loadedSrcs).toEqual([`data:image/png;base64,${img1}`, `data:image/gif;base64,${img3}`]);
    expect(
        container!.querySelector(".tc-image-gallery .tc-notice[data-tone='warning']")?.textContent,
    ).toContain("Image preview is temporarily unavailable");

    // Retry only re-fetches the failed ref-2.png without duplicating loaded images.
    failSecond = false;
    await act(async () => {
        container!.querySelector<HTMLButtonElement>(".tc-activity-actions button")?.click();
    });
    await vi.waitFor(() => {
        expect(container!.querySelectorAll(".tc-image-gallery img")).toHaveLength(3);
    });
    expect(requestedUrls.filter((u) => u.includes("/image"))).toHaveLength(4);
    expect(requestedUrls.at(-1)).toContain("imageRef=ref-2.png");
    const allSrcs = Array.from(
        container!.querySelectorAll<HTMLImageElement>(".tc-image-gallery img"),
    ).map((img) => img.getAttribute("src"));
    expect(allSrcs).toEqual([
        `data:image/png;base64,${img1}`,
        `data:image/png;base64,${img2}`,
        `data:image/gif;base64,${img3}`,
    ]);
});

test("Activity fetches an audited image only after expanding its card", async () => {
    const imageData =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+uCPEAAAAASUVORK5CYII=";
    const fetchImage = vi.fn(async (url: string, init: RequestInit) => {
        expect(url).toBe(
            "https://devshell.example/api/live/demo/workspace/image?callId=image-a&ctxId=ctx-a",
        );
        expect(init.headers).toEqual({ Authorization: "Bearer private-image-lease" });
        return {
            ok: true,
            json: async () => ({
                imageRef: "stored.png",
                mediaType: "image/png",
                encoding: "base64",
                bytes: 68,
                content: imageData,
            }),
        } as Response;
    });
    globalThis.fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) =>
        String(input).includes("/timeline")
            ? Promise.resolve(
                  new Response(
                      JSON.stringify({
                          ctxId: "ctx-a",
                          activity: [
                              {
                                  callId: "image-a",
                                  name: "artifact_viewImage",
                                  state: "completed",
                                  at: "2026-10-14T07:08:36Z",
                                  output: {
                                      imageRef: "stored.png",
                                      name: "map-marker-pending.png",
                                      mediaType: "image/png",
                                      bytes: 68,
                                  },
                              },
                          ],
                      }),
                      { status: 200 },
                  ),
              )
            : fetchImage(String(input), init!),
    ) as typeof fetch;
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
        root?.render(
            <WorkspaceDashboard
                renderItem={() => null}
                session={{
                    ctxId: "ctx-a",
                    token: "private-image-lease",
                    liveBaseUrl: "https://devshell.example/api/live/demo/workspace",
                }}
                snapshot={{
                    ctxId: "ctx-a",
                    instance: "demo",
                    cursor: 1,
                    agentBusy: false,
                    presentation: { work: [], background: [] },
                    activity: [
                        {
                            callId: "image-a",
                            name: "artifact_viewImage",
                            state: "completed",
                            at: "2026-10-14T07:08:36Z",
                            output: {
                                imageRef: "stored.png",
                                name: "map-marker-pending.png",
                                mediaType: "image/png",
                                bytes: 68,
                            },
                        },
                    ],
                }}
            />,
        );
    });
    await act(async () => {
        Array.from(container!.querySelectorAll(".dashboard-tabs button"))
            .find((entry) => entry.textContent === "Activity")
            ?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(fetchImage).not.toHaveBeenCalled();
    await act(async () => {
        container!
            .querySelector<HTMLButtonElement>(".dashboard-timeline .toolcall-compact")
            ?.click();
        await Promise.resolve();
    });
    expect(fetchImage).toHaveBeenCalledTimes(1);
    expect(container.querySelector<HTMLImageElement>(".tc-image img")?.src).toBe(
        `data:image/png;base64,${imageData}`,
    );
    expect(container.textContent).not.toContain("This audit view retains metadata");
});

test("unknown tools show human-readable fields; the optional raw view also redacts secrets", async () => {
    const view = await display({
        name: "custom_plugin",
        isError: false,
        output: {
            completed: true,
            result: { apiKey: "very-private-token", label: "scan complete" },
        },
    });
    expect(view.querySelector(".tc-fields")?.textContent).toContain("scan complete");
    expect(view.querySelector(".tc-technical summary")?.textContent).toContain("debugging only");
    expect(view.textContent).not.toContain("very-private-token");
    expect(view.querySelector(".tc-technical pre")?.textContent).toContain("[redacted]");
});

test("progress_report renders a compact report and its readable message", async () => {
    const view = await display(
        { name: "progress_report", isError: false, output: { reported: true } },
        { message: "Final Goal and Memory are now active" },
    );
    expect(view.textContent).toContain("Final Goal and Memory are now active");
});

test("file_edit without a diff reports limited content without parameter tips or a replay action", async () => {
    const view = await display({
        name: "file_edit",
        isError: false,
        output: {
            operations: [
                {
                    action: "patch",
                    path: "./app.ts",
                    status: "applied",
                    addedLines: 1,
                    removedLines: 1,
                },
            ],
        },
    });
    expect(view.textContent).toContain(
        "Only change counts were returned; no actual diff was provided.",
    );
    expect(view.textContent).not.toContain("resultDetail");
    expect(view.querySelector(".tc-view button")).toBeNull();
});

test("Activity remains useful with history toggled without a persistent mount explanation", async () => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
        root!.render(
            <WorkspaceDashboard
                renderItem={() => null}
                snapshot={{
                    ctxId: "ctx-a",
                    instance: "demo",
                    cursor: 1,
                    agentBusy: false,
                    presentation: { work: [], background: [] },
                    activity: [],
                }}
            />,
        );
    });
    await act(async () => {
        Array.from(container!.querySelectorAll("button"))
            .find((entry) => entry.textContent === "Activity")!
            .click();
    });
    expect(container.textContent).toContain("No recent audited ToolCalls for this Context.");
    expect(container.textContent).not.toContain("Inline cards");
    expect(container.textContent).not.toContain("mounted");
    await act(async () => {
        container!.querySelector<HTMLInputElement>(".workspace-setting input")!.click();
    });
    expect(container.textContent).toContain("ToolCall history is hidden.");
    expect(container.textContent).not.toContain("Recent Context audit");
    expect(container.textContent).not.toContain("mounted");
});

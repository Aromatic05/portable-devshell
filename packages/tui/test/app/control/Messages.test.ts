import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { type ReadStream, type WriteStream } from "node:tty";
import test from "node:test";
import { createTestTempDirectory } from "../../../../../test/TestTempDirectory.ts";
import { createTestIpcPath } from "../../../../../test/TestPlatformSupport.ts";
import {
    asInstanceName,
    CONTROL_PROTOCOL_VERSION,
    type ControlHostDefinition,
    type JsonValue,
    type MessageStream,
    type ToolCallRecord,
} from "@portable-devshell/shared";
import { CommentService } from "../../../../../extensions/comment/src/comment/CommentService.ts";
import { MessageStore } from "../../../../../extensions/comment/src/message/store/MessageStore.ts";
import { databaseConnection, databaseCapability } from "../../../../../extensions/comment/test/helpers/Database.ts";
import { MessagePreferenceStore } from "../../../../../extensions/comment/src/message/preference/Store.ts";
import { ControlSocketServer } from "../../../../control/src/server/transport/endpoint/Socket.ts";
import { createTuiDomainSession } from "../../../src/app/control/Client.ts";
import { TuiRuntime } from "../../../src/app/Runtime.js";
import {
    currentTuiRoute,
    currentTuiRouteScrollKey,
    readContextMessageDraft,
    selectSidebarModel,
} from "../../../src/testing.ts";
import { renderExpandableBoxLines } from "../../../src/layout/Box.js";
import { buildTuiHitRegions } from "../../../src/view/projection/HitRegion.js";
import { selectMainScreenModel } from "../../../src/view/projection/View.js";

{
    test("real Ink and control socket edit and deliver Comments only to the matching ctxId", async (t) => {
        const harness = await createHarness([
            {
                callId: "call-seed-alpha",
                ctxId: "ctx-alpha",
                input: { command: "pwd" },
                inputSummary: '{"command":"pwd"}',
                instance: "alpha" as never,
                output: { exitCode: 0, stderr: "", stdout: "/workspace\n" },
                source: "mcp",
                startedAt: "2026-08-03T00:00:00.000Z",
                status: "completed",
                toolName: "bash_run",
            },
        ]);
        t.after(async () => await harness.close());

        await harness.messages.queue({
            ctxId: "ctx-beta",
            text: "beta seed comment",
        });
        await harness.messages.queue({
            ctxId: "ctx-alpha",
            text: "alpha seed comment",
        });
        await harness.start();
        await enterAuditContext(harness, "ctx-alpha");

        harness.terminal.write("m");
        await waitUntil(
            () =>
                currentTuiRoute(harness.runtime.store.getState()).view ===
                "message",
        );
        await waitUntil(
            () =>
                harness.runtime.store.getState().ui.mainFocusId ===
                "message-composer",
        );
        await waitUntil(() =>
            messageText(harness.runtime).includes("alpha seed comment"),
        );
        const message = messageText(harness.runtime);
        assert.match(message, /alpha seed comment/u);
        assert.equal(message.includes("beta seed comment"), false);

        harness.terminal.write("\u001b[A");
        await waitUntil(
            () =>
                harness.runtime.store.getState().ui.mainFocusId ===
                "message-pending",
        );
        harness.terminal.write(" ");
        await waitUntil(
            () =>
                box(harness.runtime, "message-pending")?.expanded === true,
        );
        harness.terminal.write(" ");
        await waitUntil(
            () =>
                box(harness.runtime, "message-pending")?.expanded ===
                false,
        );
        harness.terminal.write("\u001b[B");
        await waitUntil(
            () =>
                harness.runtime.store.getState().ui.mainFocusId ===
                "message-composer",
        );

        harness.terminal.write(" ");
        await waitUntil(
            () =>
                box(harness.runtime, "message-composer")?.expanded ===
                true,
        );
        const browseDraft = renderExpandableBoxLines(
            box(harness.runtime, "message-composer")!,
            80,
        ).find((line) =>
            line.segments?.some((segment) => segment.text.includes("<empty>")),
        );
        assert.equal(
            browseDraft?.segments?.some(
                (segment) =>
                    segment.text.includes("<empty>") &&
                    segment.underline === true,
            ),
            true,
            "only the Comment value must be underlined in browse mode",
        );
        harness.terminal.write("\u001b[B");
        await waitUntil(
            () =>
                box(harness.runtime, "message-composer")
                    ?.selectedDetailLineId === "message-composer:Delivery",
        );
        harness.terminal.write("\u001b[B");
        await waitUntil(
            () =>
                box(harness.runtime, "message-composer")
                    ?.selectedDetailLineId === "message-composer:draft",
        );

        harness.terminal.write("\r");
        await waitUntil(
            () =>
                harness.runtime.store.getState().interaction.focusScope ===
                "contextMessage",
        );
        harness.terminal.write("abcd");
        await waitUntil(() => draft(harness.runtime, "ctx-alpha") === "abcd");
        harness.terminal.write("\u007f");
        await waitUntil(() => draft(harness.runtime, "ctx-alpha") === "abc");
        harness.terminal.write("\u001b[D");
        await waitUntil(() => harness.runtime.store.getState().interaction.editor?.cursor === 2);
        harness.terminal.write("\u001b[3~");
        await waitUntil(() => draft(harness.runtime, "ctx-alpha") === "ab");

        harness.terminal.write("c\r");
        await waitUntil(
            async () =>
                (await harness.messages.list("ctx-alpha")).some(
                    (message) => message.text === "abc",
                ) && draft(harness.runtime, "ctx-alpha") === "",
        );
        assert.equal(
            (await harness.messages.list("ctx-alpha")).find(
                (message) => message.text === "abc",
            )?.status,
            "sent",
        );
        assert.equal(draft(harness.runtime, "ctx-alpha"), "");
        assert.equal(
            (await harness.messages.list("ctx-beta")).some(
                (message) => message.text === "abc",
            ),
            false,
        );

        harness.terminal.write("linefeed\n");
        await waitUntil(async () =>
            (await harness.messages.list("ctx-alpha")).some(
                (message) => message.text === "linefeed",
            ),
        );
        assert.equal(
            harness.routeCalls.contextQueue >= 2,
            true,
            "Comment sends must cross the real control RPC route",
        );
    });

    test("Messages renders comment and report history and sends a Comment from the fixed composer", async (t) => {
        const report: ToolCallRecord = {
            callId: "report-call",
            completedAt: "2026-08-03T00:06:00.000Z",
            ctxId: "ctx-alpha",
            input: { message: "agent progress report" },
            inputSummary: '{"message":"agent progress report"}',
            instance: "alpha" as never,
            source: "mcp",
            startedAt: "2026-08-03T00:05:59.000Z",
            status: "completed",
            toolName: "progress_report",
            workspace: "/workspace/alpha",
        };
        const harness = await createHarness([report]);
        t.after(async () => await harness.close());
        await harness.messages.queue({
            ctxId: "ctx-alpha",
            text: "existing user comment",
        });
        await harness.start();

        harness.terminal.write("4");
        await waitUntil(
            () =>
                harness.runtime.store.getState().ui.selectedPage === "messages",
        );
        harness.terminal.write("!");
        await waitUntil(
            () =>
                harness.runtime.store.getState().ui.selectedInstance ===
                "alpha",
        );
        await waitUntil(() =>
            selectSidebarModel(
                harness.runtime.store.getState(),
                harness.runtime.reader,
            ).context.items.some(
                (entry) => entry.id === "messages:context:alpha:ctx-alpha",
            ),
        );
        assert.equal(
            harness.runtime.focusManager.setFocus({
                id: "messages:context:alpha:ctx-alpha",
                kind: "context",
            }),
            true,
        );
        harness.terminal.write("\r");
        await waitUntil(() => {
            const route = currentTuiRoute(harness.runtime.store.getState());
            return route.page === "messages" && route.view === "thread";
        });
        await waitUntil(
            () =>
                harness.runtime.store.getState().interaction.focusScope ===
                "contextMessage",
        );
        await waitUntil(() => {
            const editor = harness.runtime.store.getState().interaction.editor;
            return editor?.kind === "comment" && editor.editing === true;
        });
        assert.equal(
            harness.terminal.output.includes("\u001B[?25h"),
            false,
            "Messages must not re-enable the terminal hardware cursor while Ink owns stdout",
        );
        const redrawNonce =
            harness.runtime.store.getState().interaction.redrawNonce;
        await new Promise((resolve) => setTimeout(resolve, 550));
        assert.equal(
            harness.runtime.store.getState().interaction.redrawNonce,
            redrawNonce,
            "Comment caret must not force a whole-TUI blink redraw",
        );
        await waitUntil(() =>
            harness.terminal.output.includes("agent progress report"),
        );
        assert.match(harness.terminal.output, /existing user comment/u);

        harness.terminal.write("follow up\r");
        await waitUntil(async () =>
            (await harness.messages.list("ctx-alpha")).some(
                (message) => message.text === "follow up",
            ),
        );
        await waitUntil(
            () =>
                harness.runtime.store.getState().interaction.screenStatusByPage
                    .messages === "Comment queued.",
        );
        assert.equal(
            harness.runtime.store.getState().interaction.screenStatusByPage
                .messages,
            "Comment queued.",
        );
        assert.deepEqual(currentTuiRoute(harness.runtime.store.getState()), {
            ctxId: "ctx-alpha",
            instance: "alpha",
            page: "messages",
            view: "thread",
        });

        harness.terminal.write("\u001b");
        await waitUntil(
            () =>
                harness.runtime.store.getState().interaction.focusScope ===
                "sidebarContext",
        );
    });

    test("Messages mouse wheel scrolls the history viewport", async (t) => {
        const harness = await createHarness();
        t.after(async () => await harness.close());
        for (let index = 0; index < 24; index += 1) {
            await harness.messages.queue({
                ctxId: "ctx-alpha",
                text: `history ${index} ${"content ".repeat(8)}`,
            });
        }
        await harness.start();

        harness.terminal.write("4");
        await waitUntil(
            () =>
                harness.runtime.store.getState().ui.selectedPage === "messages",
        );
        harness.terminal.write("!");
        await waitUntil(
            () =>
                harness.runtime.store.getState().ui.selectedInstance ===
                "alpha",
        );
        await waitUntil(() =>
            selectSidebarModel(
                harness.runtime.store.getState(),
                harness.runtime.reader,
            ).context.items.some(
                (entry) => entry.id === "messages:context:alpha:ctx-alpha",
            ),
        );
        harness.runtime.focusManager.setFocus({
            id: "messages:context:alpha:ctx-alpha",
            kind: "context",
        });
        harness.terminal.write("\r");
        await waitUntil(
            () =>
                currentTuiRoute(harness.runtime.store.getState()).view ===
                "thread",
        );

        const state = harness.runtime.store.getState();
        const key = currentTuiRouteScrollKey(state);
        assert.equal(state.ui.scrollOffsets[key], Number.MAX_SAFE_INTEGER);
        const region = buildTuiHitRegions(state, harness.runtime.reader, {
            columns: 120,
            rows: 40,
        }).find((candidate) => candidate.target.kind === "messagesViewport");
        assert.ok(region);
        harness.terminal.write(`\u001B[<64;${region.x};${region.y}M`);
        await waitUntil(
            () =>
                (harness.runtime.store.getState().ui.scrollOffsets[key] ??
                    Number.MAX_SAFE_INTEGER) < Number.MAX_SAFE_INTEGER,
        );
    });

    test("Messages main panel mouse focus enters the Comment composer", async (t) => {
        const harness = await createHarness();
        t.after(async () => await harness.close());
        await harness.messages.queue({
            ctxId: "ctx-alpha",
            text: "existing comment",
        });
        await harness.start();

        harness.terminal.write("4");
        await waitUntil(
            () =>
                harness.runtime.store.getState().ui.selectedPage === "messages",
        );
        harness.terminal.write("!");
        await waitUntil(
            () =>
                harness.runtime.store.getState().ui.selectedInstance ===
                "alpha",
        );
        await waitUntil(() =>
            selectSidebarModel(
                harness.runtime.store.getState(),
                harness.runtime.reader,
            ).context.items.some(
                (entry) => entry.id === "messages:context:alpha:ctx-alpha",
            ),
        );
        harness.runtime.focusManager.setFocus({
            id: "messages:context:alpha:ctx-alpha",
            kind: "context",
        });
        harness.terminal.write("\r");
        await waitUntil(
            () =>
                harness.runtime.store.getState().interaction.focusScope ===
                "contextMessage",
        );

        harness.terminal.write("\u001b");
        await waitUntil(
            () =>
                harness.runtime.store.getState().interaction.focusScope ===
                "sidebarContext",
        );

        const region = buildTuiHitRegions(
            harness.runtime.store.getState(),
            harness.runtime.reader,
            {
                columns: 120,
                rows: 40,
            },
        ).find((candidate) => candidate.target.kind === "messagesViewport");
        assert.ok(region);
        harness.terminal.write(`\u001B[<0;${region.x};${region.y}M`);
        harness.terminal.write(`\u001B[<0;${region.x};${region.y}m`);

        await waitUntil(
            () =>
                harness.runtime.store.getState().interaction.focusScope ===
                "contextMessage",
        );
    });

    test("real Ink keeps Space, Enter, route hierarchy, logical focus and rendered highlight consistent", async (t) => {
        const toolCall: ToolCallRecord = {
            callId: "call-1",
            ctxId: "ctx-alpha",
            input: { command: "pwd" },
            inputSummary: '{"command":"pwd"}',
            instance: "alpha" as never,
            source: "mcp",
            startedAt: "2026-08-03T00:00:00.000Z",
            status: "completed",
            toolName: "bash_run",
        };
        const secondToolCall: ToolCallRecord = {
            ...toolCall,
            callId: "call-2",
            input: { path: "./README.md" },
            inputSummary: '{"path":"./README.md"}',
            startedAt: "2026-08-03T00:00:01.000Z",
            toolName: "file_read",
        };
        const harness = await createHarness([toolCall, secondToolCall]);
        t.after(async () => await harness.close());
        await harness.messages.queue({
            ctxId: "ctx-alpha",
            text: "focus message",
        });
        await harness.start();

        await selectAudit(harness);
        await focusBox(harness, "audit-context:ctx-alpha");
        const contextBox = () =>
            box(harness.runtime, "audit-context:ctx-alpha");
        assert.equal(contextBox()?.enterable, true);
        assert.deepEqual(contextBox()?.primaryAction, {
            kind: "navigate",
            route: {
                ctxId: "ctx-alpha",
                page: "audit",
                scope: "context",
                view: "context",
            },
        });

        harness.terminal.write(" ");
        await waitUntil(() => contextBox()?.expanded === true);
        assert.equal(
            currentTuiRoute(harness.runtime.store.getState()).view,
            "contexts",
        );
        harness.terminal.write(" ");
        await waitUntil(() => contextBox()?.expanded === false);

        harness.terminal.write("\r");
        await waitUntil(
            () =>
                currentTuiRoute(harness.runtime.store.getState()).view ===
                "context",
        );
        const callBox = () => box(harness.runtime, "audit-call:call-1");
        await focusBox(harness, "audit-call:call-1");
        await waitUntil(() => callBox()?.focused === true);
        assert.equal(callBox()?.enterable, false);
        assert.equal(callBox()?.primaryAction, undefined);
        assert.equal(callBox()?.expandable, true);
        assert.equal(callBox()?.expanded, false);
        assert.equal(
            currentTuiRoute(harness.runtime.store.getState()).view,
            "context",
        );

        harness.terminal.write("\r");
        await waitUntil(() => callBox()?.expanded === true);
        assert.equal(
            currentTuiRoute(harness.runtime.store.getState()).view,
            "context",
        );
        assert.equal(callBox()?.focused, true);
        assert.equal(
            harness.runtime.store.getState().ui.mainFocusId,
            callBox()?.id,
        );

        const firstDetailLine = callBox()?.selectedDetailLineId;
        harness.terminal.write("\u001b[B");
        await waitUntil(
            () =>
                callBox()?.selectedDetailLineId !== undefined &&
                callBox()?.selectedDetailLineId !== firstDetailLine,
        );
        const rememberedDetailLine = callBox()?.selectedDetailLineId;

        harness.terminal.write("\r");
        await waitUntil(() => callBox()?.expanded === false);
        harness.terminal.write("\r");
        await waitUntil(() => callBox()?.expanded === true);
        assert.equal(
            callBox()?.selectedDetailLineId,
            rememberedDetailLine,
            "Enter collapse and re-expand must preserve the selected detail line",
        );
        harness.terminal.write("\r");
        await waitUntil(() => callBox()?.expanded === false);

        harness.terminal.write("\u001b[B");
        await waitUntil(
            () =>
                harness.runtime.store.getState().ui.mainFocusId !==
                "audit-call:call-1",
        );
        const nextFocused = selectMainScreenModel(
            harness.runtime.store.getState(),
            harness.runtime.reader,
        ).boxes.find((candidate) => candidate.focused);
        assert.notEqual(nextFocused, undefined);
        assert.equal(
            harness.runtime.focusManager.currentFocus()?.id,
            nextFocused?.id,
        );

        await harness.runtime.handleInput("", { escape: true });
        await waitUntil(
            () =>
                currentTuiRoute(harness.runtime.store.getState()).view ===
                "contexts",
        );
        await waitUntil(() => contextBox()?.focused === true);
        assert.equal(
            harness.runtime.store.getState().ui.mainFocusId,
            "audit-context:ctx-alpha",
        );
    });

    interface Harness {
        close(): Promise<void>;
        messages: CommentService;
        routeCalls: { contextQueue: number };
        runtime: TuiRuntime;
        start(): Promise<void>;
        terminal: ReturnType<typeof createTerminal>;
    }

    async function createHarness(
        toolCalls: readonly ToolCallRecord[] = [],
    ): Promise<Harness> {
        const root = await createTestTempDirectory("tui-context-rpc");
        const socketPath = createTestIpcPath("tui-context-rpc", root);
        const commentStore = new MessageStore({
            filePath: join(root, "message.sqlite3"),
            openDatabase: () => databaseConnection(join(root, "message.sqlite3")),
            instanceName: "alpha",
            // Keep seeded August history inside the store's 90-day retention window.
            now: () => Date.parse("2026-08-03T00:10:00.000Z"),
        });
        const messages = new CommentService({
            appendEvent: async () => undefined,
            instanceName: "alpha",
            store: commentStore,
        });
        for (const call of toolCalls) {
            if (
                call.toolName !== "progress_report" ||
                call.status !== "completed" ||
                call.ctxId === undefined ||
                typeof call.input !== "object" ||
                call.input === null ||
                Array.isArray(call.input) ||
                typeof call.input.message !== "string"
            )
                continue;
            await commentStore.appendReport({
                callId: call.callId,
                createdAt: call.completedAt ?? call.startedAt,
                ctxId: call.ctxId,
                text: call.input.message,
            });
            assert.equal(
                (await commentStore.list({ ctxId: call.ctxId })).find(
                    (entry) => entry.kind === "report" && entry.id === call.callId,
                )?.text,
                call.input.message,
                "seeded report must survive retention before the TUI starts",
            );
        }
        const preferences = new MessagePreferenceStore(
            join(root, "message-preferences.json"),
            databaseCapability(() => join(root, "message-preferences.sqlite3")),
        );
        const routeCalls = { contextQueue: 0 };
        const server = new ControlSocketServer({
            routes: {
                hosts: () =>
                    createRoutes(
                        messages,
                        commentStore,
                        preferences,
                        toolCalls,
                        routeCalls,
                    ),
                onChange: () => () => undefined,
            },
            socketPath,
        });
        await server.start();
        const domains = createTuiDomainSession({ socketPath });
        const terminal = createTerminal();
        const runtime = new TuiRuntime(
            { stdin: terminal.stdin, stdout: terminal.stdout },
            { domains, inkDebug: true },
        );
        let running: Promise<void> | undefined;

        return {
            messages,
            routeCalls,
            runtime,
            terminal,
            async start() {
                running = runtime.run();
                await waitUntil(
                    () =>
                        runtime.store.getState().connection.status ===
                        "connected",
                ).catch((error) => {
                    throw new Error(
                        `${error instanceof Error ? error.message : String(error)}: ${JSON.stringify(runtime.store.getState().connection)}`,
                    );
                });
                await waitUntil(() =>
                    runtime.reader.instances.instances.some(
                        (instance) => instance.name === "alpha",
                    ),
                );
                await waitUntil(() =>
                    runtime.reader.context.contexts.some(
                        (context) => context.ctxId === "ctx-alpha",
                    ),
                ).catch((error) => {
                    throw new Error(
                        `${error instanceof Error ? error.message : String(error)}: ${String(runtime.reader.context.failure?.message ?? "Context has not loaded")}`,
                    );
                });
                await waitUntil(() => terminal.rawModes.includes(true)).catch(
                    (error) => {
                        throw new Error(
                            `${error instanceof Error ? error.message : String(error)}\n${terminal.output}`,
                        );
                    },
                );
            },
            async close() {
                await runtime.stop();
                if (running !== undefined) await running;
                domains.close();
                await server.stop();
                await commentStore.close();
                await preferences.close();
                await rm(root, { force: true, recursive: true });
            },
        };
    }

    function createRoutes(
        messages: CommentService,
        messageStore: MessageStore,
        preferences: MessagePreferenceStore,
        toolCalls: readonly ToolCallRecord[],
        routeCalls: { contextQueue: number },
    ): readonly ControlHostDefinition[] {
        const snapshot = {
            connectionState: "connected",
            daemonState: "running",
            lastSeq: 1,
            name: "alpha",
            ready: true,
            status: "ready",
        };
        const configView = {
            control: { artifactDirectTransfer: false, logLevel: "info" },
            instances: [
                {
                    approvalPolicy: { mode: "ask" },
                    enabled: true,
                    extensions: {},
                    mcp: {
                        auth: { mode: "none" },
                        enabled: true,
                        path: "/alpha/mcp",
                    },
                    name: "alpha",
                    provider: "local",
                    security: { mode: "disabled" },
                    workspace: { enabled: true },
                },
            ],
            mcp: {
                enabled: true,
                listenHost: "127.0.0.1",
                listenPort: 3210,
                oauth2: { approval: "tui" },
            },
            web: {
                auth: { mode: "none" },
                enabled: false,
                listenHost: "127.0.0.1",
                listenPort: 0,
                publicBaseUrl: "http://127.0.0.1",
            },
        };
        const emptySubscription = async (stream: MessageStream) => {
            await stream.send({
                name: "seed",
                payload: { events: [] },
            });
        };
        return [
            {
                host: "@control",
                ports: [
                    {
                        name: "server",
                        operations: [
                            {
                                name: "hello",
                                handle: () => ({
                                    capabilities: [
                                        "request",
                                        "stream",
                                        "streamResume",
                                    ],
                                    protocolVersion: CONTROL_PROTOCOL_VERSION,
                                }),
                            },
                        ],
                    },
                    {
                        name: "message",
                        operations: [
                            {
                                name: "preferences",
                                handle: async () =>
                                    (await preferences.read()) as unknown as JsonValue,
                            },
                            {
                                name: "updatePreferences",
                                handle: async (request) =>
                                    (await preferences.update(
                                        (request.payload ?? {}) as never,
                                    )) as unknown as JsonValue,
                            },
                        ],
                    },
                    {
                        name: "object",
                        operations: [
                            {
                                name: "invoke",
                                handle: (incoming) => {
                                    const request = (incoming.payload ?? {}) as {
                                        method: string;
                                        path: string;
                                    };
                                    const key = `${request.path}:${request.method}`;
                                    let value: JsonValue;
                                    switch (key) {
                                        case "/control/server:ping":
                                            value = { pong: true };
                                            break;
                                        case "/control/server:status":
                                            value = {
                                                instanceCount: 1,
                                                ok: true,
                                            };
                                            break;
                                        case "/control/config:snapshot":
                                            value = {
                                                revision: 1,
                                                view: configView,
                                            };
                                            break;
                                        case "/control/instances:snapshotInstances":
                                            value = {
                                                instances: [
                                                    {
                                                        enabled: true,
                                                        homeDirectory:
                                                            "/workspace/alpha",
                                                        mcpEnabled: true,
                                                        name: "alpha",
                                                        snapshot,
                                                    },
                                                ],
                                                revision: 1,
                                            };
                                            break;
                                        case "/contexts:snapshot":
                                            value = {
                                                revision: 1,
                                                contexts: [
                                                    {
                                                        createdAt:
                                                            "2026-08-03T00:00:00.000Z",
                                                        ctxId: "ctx-alpha",
                                                        environments: [
                                                            {
                                                                instance:
                                                                    "alpha",
                                                                workspace:
                                                                    "/workspace/alpha",
                                                            },
                                                        ],
                                                        expiresAt:
                                                            "2099-08-03T01:00:00.000Z",
                                                        instance: "alpha",
                                                        lastAccessedAt:
                                                            "2026-08-03T00:05:00.000Z",
                                                        principal:
                                                            "client-alpha",
                                                        status: "active",
                                                        workspace:
                                                            "/workspace/alpha",
                                                    },
                                                ],
                                            };
                                            break;
                                        case "/control/auth:status":
                                            value = { running: false };
                                            break;
                                        case "/control/auth:listApprovals":
                                            value = [];
                                            break;
                                        case "/control/overview:get":
                                            value = overview();
                                            break;
                                        default:
                                            throw new Error(
                                                `Unexpected object invoke: ${key}`,
                                            );
                                    }
                                    return value;
                                },
                            },
                        ],
                        streams: [
                            { name: "subscribe", handle: emptySubscription },
                        ],
                    },
                    {
                        name: "extension",
                        operations: [
                            { name: "tuiPages", handle: () => [] },
                            { name: "tuiPage", handle: () => ({}) },
                        ],
                    },
                    {
                        name: "artifact",
                        operations: [
                            {
                                name: "snapshot",
                                handle: () => ({
                                    lastSeq: 1,
                                    shares: [],
                                    transfers: [],
                                }),
                            },
                        ],
                        streams: [
                            { name: "subscribe", handle: emptySubscription },
                        ],
                    },
                ],
            },
            {
                host: asInstanceName("alpha"),
                ports: [
                    {
                        name: "process",
                        operations: [
                            {
                                name: "refresh",
                                handle: () => ({ lastSeq: 1, snapshot }),
                            },
                            {
                                name: "snapshot",
                                handle: () => ({ lastSeq: 1, snapshot }),
                            },
                            { name: "readLogs", handle: () => [] },
                        ],
                        streams: [
                            { name: "subscribe", handle: emptySubscription },
                        ],
                    },
                    {
                        name: "task",
                        operations: [
                            {
                                name: "getGoals",
                                handle: () => ({ goals: [], lastSeq: 1 }),
                            },
                        ],
                        streams: [
                            { name: "subscribe", handle: emptySubscription },
                        ],
                    },
                    {
                        name: "message",
                        operations: [
                            {
                                name: "listMessageEntries",
                                handle: async (request) =>
                                    ({
                                        entries: await messageStore.list(
                                            (request.payload ?? {}) as never,
                                        ),
                                        lastSeq: 1,
                                    }) as unknown as JsonValue,
                            },
                            {
                                name: "listContextMessages",
                                handle: async (request) => {
                                    const payload = (request.payload ?? {}) as {
                                        ctxId?: string;
                                    };
                                    return {
                                        lastSeq: 1,
                                        messages: await messages.list(
                                            payload.ctxId,
                                        ),
                                    } as unknown as JsonValue;
                                },
                            },
                            {
                                name: "queueContextMessage",
                                handle: async (request) => {
                                    const payload = request.payload as {
                                        ctxId: string;
                                        text: string;
                                    };
                                    routeCalls.contextQueue += 1;
                                    return (await messages.queue(
                                        payload,
                                    )) as unknown as JsonValue;
                                },
                            },
                        ],
                        streams: [
                            { name: "subscribe", handle: emptySubscription },
                        ],
                    },
                    {
                        name: "tool",
                        operations: [
                            {
                                name: "listCalls",
                                handle: () =>
                                    [...toolCalls] as unknown as JsonValue,
                            },
                        ],
                        streams: [
                            { name: "subscribe", handle: emptySubscription },
                        ],
                    },
                    {
                        name: "approval",
                        operations: [
                            { name: "list", handle: () => [] },
                            {
                                name: "snapshot",
                                handle: () => ({ approvals: [], lastSeq: 1 }),
                            },
                        ],
                        streams: [
                            { name: "subscribe", handle: emptySubscription },
                        ],
                    },
                ],
            },
        ];
    }

    function overview(): JsonValue {
        return {
            activity: [],
            alerts: [],
            controller: { pid: process.pid, uptimeSeconds: 1 },
            counts: {
                failedCalls24h: 0,
                instancesAttention: 0,
                instancesCritical: 0,
                instancesReady: 1,
                instancesTotal: 1,
                pendingApprovals: 0,
            },
            generatedAt: "2026-08-03T00:00:00.000Z",
            health: "healthy",
            instances: [],
        };
    }

    async function selectAudit(harness: Harness): Promise<void> {
        harness.terminal.write("5");
        await waitUntil(
            () => harness.runtime.store.getState().ui.selectedPage === "audit",
        );
        harness.terminal.write("!");
        await waitUntil(
            () =>
                harness.runtime.store.getState().ui.selectedInstance ===
                "alpha",
        );
        await waitUntil(
            () => box(harness.runtime, "audit-context:ctx-alpha") !== undefined,
        ).catch((error) => {
            const state = harness.runtime.store.getState();
            const calls = harness.runtime.reader.toolCalls.instances.alpha;
            throw new Error(
                `Audit context missing: route=${JSON.stringify(currentTuiRoute(state))} selectedInstance=${state.ui.selectedInstance ?? "none"} contexts=${harness.runtime.reader.context.contexts.map((entry) => entry.ctxId).join(",")} toolCalls=${calls?.calls.length ?? "not loaded"} toolError=${calls?.failure?.message ?? "none"}`,
                { cause: error },
            );
        });
        for (let attempt = 0; attempt < 5; attempt += 1) {
            const outputBefore = harness.terminal.output.length;
            harness.terminal.write("\t");
            await waitUntil(
                () => harness.terminal.output.length > outputBefore,
            );
            if (
                harness.runtime.store.getState().interaction.focusScope ===
                "mainBoxes"
            )
                return;
        }
        throw new Error(
            `Tab did not enter the main panel: scope=${harness.runtime.store.getState().interaction.focusScope} focus=${JSON.stringify(harness.runtime.focusManager.currentFocus())}`,
        );
    }

    async function enterAuditContext(
        harness: Harness,
        ctxId: string,
    ): Promise<void> {
        await selectAudit(harness);
        harness.runtime.store.setSidebarCursor({
            id: `audit:context:${ctxId}`,
            kind: "context",
        });
        harness.runtime.store.setFocusScope("sidebarContext");
        harness.terminal.write("\r");
        await waitUntil(
            () =>
                currentTuiRoute(harness.runtime.store.getState()).view ===
                "context",
        );
        for (let attempt = 0; attempt < 5; attempt += 1) {
            const outputBefore = harness.terminal.output.length;
            harness.terminal.write("\t");
            await waitUntil(
                () => harness.terminal.output.length > outputBefore,
            );
            if (
                harness.runtime.store.getState().interaction.focusScope ===
                "mainBoxes"
            )
                return;
        }
        throw new Error(
            `Tab did not enter Audit main panel: scope=${harness.runtime.store.getState().interaction.focusScope}`,
        );
    }

    async function focusBox(harness: Harness, id: string): Promise<void> {
        for (let index = 0; index < 20; index += 1) {
            if (harness.runtime.store.getState().ui.mainFocusId === id) return;
            const previousFocus =
                harness.runtime.store.getState().ui.mainFocusId;
            const outputBefore = harness.terminal.output.length;
            harness.terminal.write("\u001b[B");
            await waitUntil(
                () =>
                    harness.runtime.store.getState().ui.mainFocusId !==
                    previousFocus,
            );
            await waitUntil(
                () => harness.terminal.output.length > outputBefore,
            );
        }
        throw new Error(
            `Unable to focus ${id}; current focus is ${harness.runtime.store.getState().ui.mainFocusId ?? "none"}`,
        );
    }

    function box(runtime: TuiRuntime, id: string) {
        return selectMainScreenModel(
            runtime.store.getState(),
            runtime.reader,
        ).boxes.find((candidate) => candidate.id === id);
    }

    function draft(runtime: TuiRuntime, ctxId: string): string {
        return readContextMessageDraft(
            runtime.store.getState(),
            "alpha",
            ctxId,
        );
    }

    function messageText(runtime: TuiRuntime): string {
        return selectMainScreenModel(runtime.store.getState(), runtime.reader)
            .boxes.flatMap((candidate) => [
                candidate.title,
                ...candidate.collapsedLines.map((line) => line.text),
                ...candidate.expandedLines.map((line) => line.text),
            ])
            .join("\n");
    }

    function createTerminal(): {
        output: string;
        rawModes: boolean[];
        stdin: ReadStream;
        stdout: WriteStream;
        write(value: string): void;
    } {
        class Input extends PassThrough {
            readonly isTTY = true;
            readonly rawModes: boolean[] = [];
            ref(): this {
                return this;
            }
            setRawMode(enabled: boolean): this {
                this.rawModes.push(enabled);
                return this;
            }
            unref(): this {
                return this;
            }
        }
        class Output extends PassThrough {
            readonly columns = 120;
            readonly isTTY = true;
            readonly rows = 40;
        }
        const input = new Input();
        const output = new Output();
        let captured = "";
        output.on("data", (chunk) => {
            captured += chunk.toString();
        });
        return {
            get output() {
                return captured;
            },
            rawModes: input.rawModes,
            stdin: input as unknown as ReadStream,
            stdout: output as unknown as WriteStream,
            write(value: string) {
                input.write(value);
            },
        };
    }

    async function waitUntil(
        predicate: () => boolean | Promise<boolean>,
        timeoutMs = 10_000,
    ): Promise<void> {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
            if (await predicate()) return;
            await new Promise<void>((resolve) => setImmediate(resolve));
        }
        throw new Error("Timed out waiting for TUI state.");
    }
}

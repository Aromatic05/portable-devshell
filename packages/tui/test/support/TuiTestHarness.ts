import { createElement, type ReactElement } from "react";
import { PassThrough } from "node:stream";
import type { ReadStream, WriteStream } from "node:tty";
import { stripVTControlCharacters } from "node:util";
import { render } from "ink";
import {
    asInstanceName,
    type ApprovalRequest,
    type ContextRecord,
    type JsonValue,
    type MessageStream,
} from "@portable-devshell/shared";
import {
    buildFocusGraphForState,
    selectMainScreenModel,
    TuiAppStore,
    TuiCommandDispatcher,
    TuiFocusManager,
} from "../../src/testing.ts";
import type { TuiCommandDispatcherOptions } from "../../src/interaction/command/Dispatch.ts";
import type { TuiUiIntent } from "../../src/state/Interaction.ts";
import type { TuiPageId } from "../../src/state/Ui.ts";
import { TuiOverlayView } from "../../src/view/overlay/View.tsx";
import { TuiScreenRouter } from "../../src/view/shell/Router.tsx";
import { TuiTestDomains } from "./DomainHarness.ts";

export function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<T>((yes, no) => {
        resolve = yes;
        reject = no;
    });
    return { promise, resolve, reject };
}

export async function yieldEventLoop(): Promise<void> {
    await new Promise<void>((resolve) => setImmediate(resolve));
}

export async function waitUntil(
    predicate: () => boolean | Promise<boolean>,
    timeoutMs = 10_000,
    message = "Timed out waiting for TUI state.",
): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (await predicate()) return;
        await yieldEventLoop();
    }
    throw new Error(message);
}

export function createTuiFocusManager(store: TuiAppStore, domains: TuiTestDomains) {
    const model = () => selectMainScreenModel(store.getState(), domains.reader);
    return new TuiFocusManager(store, {
        boxIdForLine: (id) =>
            model().boxes.find((box) => box.expandedLines.some((line) => line.id === id))?.id,
        currentPage: () => store.getState().ui.selectedPage,
        expandedKeyFor: (id) => model().boxes.find((box) => box.id === id)?.expandedKey,
        graphFor: (page, mode) =>
            buildFocusGraphForState(
                {
                    ...store.getState(),
                    interaction: { ...store.getState().interaction, focusScope: mode },
                    ui: { ...store.getState().ui, selectedPage: page },
                },
                domains.reader,
            ),
        mode: () => store.getState().interaction.focusScope,
    });
}

export function createTuiDispatcher(
    store: TuiAppStore,
    domains: TuiTestDomains,
    focusManager: TuiFocusManager,
    overrides: Partial<TuiCommandDispatcherOptions> = {},
) {
    return new TuiCommandDispatcher({
        store,
        focusManager,
        projection: domains.projection,
        mainViewportRows: () => 24,
        onApprovalDecision: async () => undefined,
        onInstanceAction: async () => undefined,
        onOpenTerminal: async () => undefined,
        onPageReload: async () => undefined,
        onQuit: async () => undefined,
        onRedraw: () => undefined,
        onToolCall: async () => true,
        ...overrides,
    });
}

export function createTuiHarness(
    overrides: Partial<TuiCommandDispatcherOptions> = {},
    options: { maxRawEvents?: number; page?: TuiPageId; instance?: string } = {},
) {
    const domains = new TuiTestDomains();
    const store = new TuiAppStore(
        options.maxRawEvents === undefined ? undefined : { maxRawEvents: options.maxRawEvents },
    );
    domains.setInstances([
        { name: "alpha", enabled: true, mcpEnabled: true },
        { name: "beta", enabled: true, mcpEnabled: true },
    ]);
    store.setSelectedPage(options.page ?? "instances");
    store.setSelectedInstance(options.instance ?? "alpha");
    const model = () => selectMainScreenModel(store.getState(), domains.reader);
    const focusManager = createTuiFocusManager(store, domains);
    const dispatcher = createTuiDispatcher(store, domains, focusManager, overrides);
    const top = () => store.getState().interaction.overlays.at(-1);
    const confirm = async (
        instance = "alpha",
        confirmIntent: TuiUiIntent = { type: "instance.delete", instance },
    ) => {
        await dispatcher.dispatch({
            type: "overlay.openConfirm",
            title: `Delete ${instance}`,
            body: `Delete ${instance}?`,
            confirmLabel: "Delete",
            confirmIntent,
        });
        await dispatcher.dispatch({ type: "confirm.focus", button: "confirm" });
    };
    return { domains, store, dispatcher, focusManager, top, confirm, model };
}

export const round4Tui = (overrides: Partial<TuiCommandDispatcherOptions> = {}) =>
    createTuiHarness(overrides);

export const round6Tui = (overrides: Partial<TuiCommandDispatcherOptions> = {}) =>
    createTuiHarness(overrides, { maxRawEvents: 3 });

export async function renderInk(element: ReactElement, columns?: number): Promise<string> {
    const output = new PassThrough();
    if (columns !== undefined) Object.assign(output, { columns });
    let captured = "";
    output.on("data", (chunk) => {
        captured += chunk.toString();
    });
    const view = render(element, {
        debug: true,
        patchConsole: false,
        exitOnCtrlC: false,
        stdout: output as unknown as WriteStream,
    });
    try {
        await yieldEventLoop();
    } finally {
        view.cleanup();
        output.destroy();
    }
    return stripVTControlCharacters(captured);
}

export async function renderTuiOverlay(harness: {
    domains: TuiTestDomains;
    store: TuiAppStore;
}): Promise<string> {
    return await renderInk(
        createElement(TuiOverlayView, {
            reader: harness.domains.reader,
            state: harness.store.getState(),
            viewportRows: 24,
            width: 100,
        }),
    );
}

export async function renderTuiScreen(harness: {
    domains: TuiTestDomains;
    store: TuiAppStore;
}): Promise<string> {
    return await renderInk(
        createElement(TuiScreenRouter, {
            reader: harness.domains.reader,
            state: harness.store.getState(),
            viewportRows: 60,
            boxInnerWidth: 96,
            contentWidth: 100,
        }),
    );
}

export interface TestTerminal {
    output: string;
    rawModes: boolean[];
    resize(columns: number, rows: number): void;
    stdin: ReadStream;
    stdout: WriteStream;
    write(value: string | Uint8Array): void;
}

export function createTestTerminal(
    options: { columns?: number; rows?: number } = {},
): TestTerminal {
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
        columns = options.columns ?? 120;
        readonly isTTY = true;
        rows = options.rows ?? 40;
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
        resize(columns: number, rows: number) {
            output.columns = columns;
            output.rows = rows;
            output.emit("resize");
        },
        stdin: input as unknown as ReadStream,
        stdout: output as unknown as WriteStream,
        write(value: string | Uint8Array) {
            input.write(value);
        },
    };
}

export async function writeCharacters(
    terminal: Pick<TestTerminal, "write">,
    value: string,
): Promise<void> {
    for (const character of value) {
        terminal.write(character);
        await yieldEventLoop();
    }
}

export function mouseSequence(
    button: number,
    x: number,
    y: number,
    kind: "press" | "release",
): string {
    return `\u001B[<${button};${x};${y}${kind === "press" ? "M" : "m"}`;
}

export function countOccurrences(value: string, needle: string): number {
    return value.split(needle).length - 1;
}

export async function emptySubscription(stream: MessageStream): Promise<void> {
    await stream.send({ name: "seed", payload: { events: [] } });
}

export function emptyMessagePreferences(): JsonValue {
    return {
        hiddenContexts: {},
        orderByWorkspace: {},
        titles: {},
        version: 1,
        workspaceOrder: [],
    };
}

export function makeApproval(
    instance: string,
    overrides: Partial<ApprovalRequest> = {},
): ApprovalRequest {
    return {
        approvalId: "same-approval",
        callId: "same-call",
        instance: asInstanceName(instance),
        ctxId: "old-context",
        toolName: "bash_run",
        inputSummary: `deploy-${instance}`,
        reason: "Review operation",
        riskLevel: "high",
        source: "mcp",
        status: "pending",
        createdAt: "2026-10-20T00:00:00Z",
        expiresAt: "2099-01-01T00:00:00Z",
        ...overrides,
    };
}

export function makeContextRecord(
    ctxId: string,
    status: ContextRecord["status"] = "active",
    instance = "alpha",
): ContextRecord {
    return {
        createdAt: "2026-08-02T00:00:00.000Z",
        ctxId,
        environments: [{ instance, workspace: `/workspace/${instance}` }],
        expiresAt: "2099-08-02T01:00:00.000Z",
        lastAccessedAt: "2026-08-02T00:05:00.000Z",
        principal: "client-alpha",
        status,
    };
}

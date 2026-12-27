import type {
    HarnessClient,
    UploadAttachmentInput,
} from "@portable-devshell/harness-client-runtime";
import type * as C from "@portable-devshell/harness-contracts";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ChatView } from "../src/components/chat/ChatView.js";
import { WorkspaceFilesTab } from "../src/components/inspector/WorkspaceFilesTab.js";
import * as T from "./WebTestSupport.js";

/**
 * Class-based mock client mirroring HarnessRestClient.prototype.uploadAttachment:
 * `uploadAttachment` is a prototype method reading `this.fetchJson(...)`, so passing
 * `client.uploadAttachment` unbound throws `Cannot read properties of undefined`.
 */
class StrictPrototypeAttachmentClient {
    readonly fetchCalls: Array<{ path: string; body: unknown }> = [];
    readonly sentMessages: unknown[] = [];
    readonly sentCommands: unknown[] = [];
    private seq = 0;

    protected async fetchJson(path: string, body: unknown): Promise<C.AttachmentRecord> {
        this.fetchCalls.push({ path, body });
        const name =
            typeof body === "object" &&
            body !== null &&
            "name" in body &&
            typeof body.name === "string"
                ? body.name
                : "attachment";
        const mimeType =
            typeof body === "object" &&
            body !== null &&
            "mimeType" in body &&
            typeof body.mimeType === "string"
                ? body.mimeType
                : "text/plain";
        return {
            id: `att-${++this.seq}`,
            name,
            mimeType,
            size: 12,
            createdAt: T.NOW,
        };
    }

    async uploadAttachment(input: UploadAttachmentInput): Promise<C.AttachmentRecord> {
        return this.fetchJson("/api/attachments", input);
    }

    async sendMessage(input: unknown): Promise<{ ok: true }> {
        this.sentMessages.push(input);
        return { ok: true };
    }

    async sendCommand(command: C.HarnessCommand): Promise<{ ok: true }> {
        this.sentCommands.push(command);
        return { ok: true };
    }

    async answerQuestion(
        questionId: string,
        payload: {
            selectedOptionIds?: readonly string[];
            answer?: string;
            cancelled?: boolean;
        },
    ): Promise<{ ok: true }> {
        this.sentCommands.push({ type: "question.answer", questionId, ...payload });
        return { ok: true };
    }

    async listWorkspaceFiles(): Promise<{ files: string[] }> {
        return { files: [] };
    }
}

function makeDeferred<V>() {
    let resolve!: (value: V) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<V>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

function numberedLines(prefix: string, count: number): string {
    return Array.from({ length: count }, (_, i) => `${prefix} line ${i + 1}`).join("\n");
}

describe("ChatView attachment uploads bind client `this` across all surfaces (P1-1)", () => {
    it("uploads attachments on an existing thread without detaching `this`", async () => {
        const client = new StrictPrototypeAttachmentClient();
        const thread = T.makeThread({ id: "t-upload-existing" });
        const { container } = render(
            <ChatView
                {...T.makeChatViewProps({
                    client: client as unknown as HarnessClient,
                    activeThread: thread,
                    allThreads: [thread],
                    threadDetail: T.makeThreadDetail(),
                    detailsOpen: false,
                })}
            />,
        );

        const fileInput = container.querySelector<HTMLInputElement>('input[type="file"]');
        expect(fileInput).not.toBeNull();
        const file = new File(["hello world"], "existing-note.txt", { type: "text/plain" });
        fireEvent.change(fileInput!, { target: { files: [file] } });

        await waitFor(() => {
            expect(client.fetchCalls).toHaveLength(1);
            expect(screen.getByText("existing-note.txt")).toBeInTheDocument();
        });
        expect(client.fetchCalls[0]!.path).toBe("/api/attachments");

        const sendBtn = screen.getByRole("button", { name: /^Send/i });
        fireEvent.click(sendBtn);

        await waitFor(() => {
            expect(client.sentMessages).toHaveLength(1);
        });
        expect(client.sentMessages[0]).toMatchObject({
            threadId: "t-upload-existing",
            attachments: [expect.objectContaining({ id: "att-1", name: "existing-note.txt" })],
        });
    });

    it("uploads attachments on the new-thread launchpad composer without detaching `this`", async () => {
        const client = new StrictPrototypeAttachmentClient();
        const onLaunchpadSend = vi.fn();
        const { container } = render(
            <ChatView
                {...T.makeChatViewProps({
                    client: client as unknown as HarnessClient,
                    activeThread: undefined,
                    allThreads: [],
                    detailsOpen: false,
                    onLaunchpadSend,
                })}
            />,
        );

        const fileInput = container.querySelector<HTMLInputElement>('input[type="file"]');
        expect(fileInput).not.toBeNull();
        const file = new File(["spec body"], "launchpad-spec.md", { type: "text/markdown" });
        fireEvent.change(fileInput!, { target: { files: [file] } });

        await waitFor(() => {
            expect(client.fetchCalls).toHaveLength(1);
            expect(screen.getByText("launchpad-spec.md")).toBeInTheDocument();
        });

        const sendBtn = screen.getByRole("button", { name: /^Send/i });
        fireEvent.click(sendBtn);

        await waitFor(() => {
            expect(onLaunchpadSend).toHaveBeenCalledTimes(1);
        });
        expect(onLaunchpadSend).toHaveBeenCalledWith(
            expect.objectContaining({
                attachments: [expect.objectContaining({ id: "att-1", name: "launchpad-spec.md" })],
            }),
        );
    });

    it("uploads attachments on an ask-user question reply without detaching `this`", async () => {
        const client = new StrictPrototypeAttachmentClient();
        const thread = T.makeThread({ id: "t-upload-question" });
        const question: C.UserQuestionRecord = {
            id: "q-upload-1",
            threadId: thread.id,
            turnId: "turn-1",
            prompt: "Please attach the failing log file.",
            allowFreeText: true,
            status: "pending",
            createdAt: T.NOW,
        };
        render(
            <ChatView
                {...T.makeChatViewProps({
                    client: client as unknown as HarnessClient,
                    activeThread: thread,
                    allThreads: [thread],
                    threadDetail: T.makeThreadDetail(),
                    pendingQuestions: [question],
                    detailsOpen: false,
                })}
            />,
        );

        const banner = screen.getByTestId("question-banner");
        const qFileInput = banner.querySelector<HTMLInputElement>('input[type="file"]');
        expect(qFileInput).not.toBeNull();
        const file = new File(["stack trace"], "error.log", { type: "text/plain" });
        fireEvent.change(qFileInput!, { target: { files: [file] } });

        await waitFor(() => {
            expect(client.fetchCalls).toHaveLength(1);
            expect(within(banner).getByText("error.log")).toBeInTheDocument();
        });

        T.clickBtn(/Submit/i, banner);

        await waitFor(() => {
            expect(client.sentCommands).toHaveLength(1);
        });
        expect(client.sentCommands[0]).toMatchObject({
            type: "question.answer",
            questionId: "q-upload-1",
            attachments: [expect.objectContaining({ id: "att-1", name: "error.log" })],
        });
    });
});

describe("WorkspaceFilesTab prevents quoting stale file during file switch (P2-5)", () => {
    it("never emits A.md:L22 while switching to slow-loading B.md:L22, then emits B.md:L22 once loaded", async () => {
        const bDeferred = makeDeferred<{ path: string; content: string }>();
        const listWorkspaceFiles = vi.fn(async () => ({ files: ["A.md", "B.md"] }));
        const readWorkspaceFile = vi.fn(async (_tid: string, path: string) => {
            if (path === "A.md") {
                return { path: "A.md", content: numberedLines("A-content", 30) };
            }
            return bDeferred.promise;
        });
        const client = {
            listWorkspaceFiles,
            readWorkspaceFile,
        } as unknown as HarnessClient;
        const onInsertMention = vi.fn();

        const { rerender } = render(
            <WorkspaceFilesTab
                threadId="t-quote-race"
                client={client}
                requestedFilePath="A.md"
                onInsertMention={onInsertMention}
            />,
        );

        const viewer = await screen.findByTestId("sheet-file-viewer");
        await waitFor(() => {
            expect(viewer).toHaveTextContent("A-content line 1");
        });

        // Confirm quoting A.md works once A.md is loaded
        T.clickId("fv-cite-btn", viewer);
        expect(onInsertMention).toHaveBeenCalledTimes(1);
        expect(onInsertMention).toHaveBeenLastCalledWith("A.md");
        onInsertMention.mockClear();

        // Switch to B.md at line 22 while B.md's network read is still pending
        rerender(
            <WorkspaceFilesTab
                threadId="t-quote-race"
                client={client}
                requestedFilePath="B.md"
                requestedFileLine={22}
                onInsertMention={onInsertMention}
            />,
        );

        // Header must reflect B.md (never A.md:L22), body must not display A.md's lines
        expect(viewer).toHaveTextContent("Reading file...");
        expect(viewer).not.toHaveTextContent("A-content line 1");
        expect(viewer.querySelector(".fv-path-wrap")).toHaveTextContent("B.md:L22");
        expect(viewer.querySelector(".fv-path-wrap")).not.toHaveTextContent("A.md");

        // Clicking Quote while B.md is still loading must NEVER emit A.md:L22
        const citeBtnLoading = T.byId("fv-cite-btn", viewer);
        expect(citeBtnLoading).toBeDisabled();
        fireEvent.click(citeBtnLoading);
        expect(onInsertMention).not.toHaveBeenCalled();

        // Now resolve B.md and verify line 22 highlights and Quote emits B.md:L22
        await act(async () => {
            bDeferred.resolve({ path: "B.md", content: numberedLines("B-content", 30) });
            await bDeferred.promise;
        });

        await waitFor(() => {
            const hl = viewer.querySelector('[data-line="22"][data-highlighted="true"]');
            expect(hl).not.toBeNull();
            expect(hl).toHaveTextContent("B-content line 22");
        });

        const citeBtnReady = T.byId("fv-cite-btn", viewer);
        expect(citeBtnReady).not.toBeDisabled();
        fireEvent.click(citeBtnReady);
        expect(onInsertMention).toHaveBeenCalledTimes(1);
        expect(onInsertMention).toHaveBeenCalledWith("B.md:L22");
    });

    it("clears previous line selection and blocks stale quoting when switching files via tabs", async () => {
        const bDeferred = makeDeferred<{ path: string; content: string }>();
        const listWorkspaceFiles = vi.fn(async () => ({ files: ["A.md", "B.md"] }));
        const readWorkspaceFile = vi.fn(async (_tid: string, path: string) => {
            if (path === "A.md") {
                return { path: "A.md", content: numberedLines("A-tab", 10) };
            }
            return bDeferred.promise;
        });
        const client = {
            listWorkspaceFiles,
            readWorkspaceFile,
        } as unknown as HarnessClient;
        const onInsertMention = vi.fn();

        const { rerender } = render(
            <WorkspaceFilesTab
                threadId="t-tab-race"
                client={client}
                requestedFilePath="A.md"
                requestedFileLine={5}
                onInsertMention={onInsertMention}
            />,
        );

        const viewer = await screen.findByTestId("sheet-file-viewer");
        await waitFor(() => {
            expect(viewer).toHaveTextContent("A-tab line 5");
        });

        // Switch to B.md without a line number
        rerender(
            <WorkspaceFilesTab
                threadId="t-tab-race"
                client={client}
                requestedFilePath="B.md"
                onInsertMention={onInsertMention}
            />,
        );

        expect(viewer.querySelector(".fv-path-wrap")).toHaveTextContent("B.md");
        expect(viewer.querySelector(".fv-path-wrap")).not.toHaveTextContent(":L5");
        expect(T.byId("fv-cite-btn", viewer)).toBeDisabled();
        fireEvent.click(T.byId("fv-cite-btn", viewer));
        expect(onInsertMention).not.toHaveBeenCalled();

        await act(async () => {
            bDeferred.resolve({ path: "B.md", content: numberedLines("B-tab", 10) });
            await bDeferred.promise;
        });

        await waitFor(() => {
            expect(viewer).toHaveTextContent("B-tab line 1");
        });
        fireEvent.click(T.byId("fv-cite-btn", viewer));
        expect(onInsertMention).toHaveBeenCalledTimes(1);
        expect(onInsertMention).toHaveBeenCalledWith("B.md");
    });
});

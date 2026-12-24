import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { asInstanceName } from "@portable-devshell/shared";
import type { ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
    selectWebMessageEntries,
    selectWebMessageHistorySessions,
    selectWebMessageSessions,
} from "../../../src/view/page/activity/messages/Model.js";
import type { WebRoute } from "../../../src/app/Route.js";
import type { WebState } from "../../../src/state/Model.js";
import { WebStore } from "../../../src/state/Store.js";
import { buildMessageMarkdown } from "../../../src/view/page/activity/messages/Export.js";
import { formatMessageDate } from "../../../src/view/page/activity/messages/message/History.js";
import { Messages } from "../../../src/view/page/activity/messages/Page.js";

import { WebTestDomains, withWebDomains } from "../../support/DomainHarness.js";
import { deferred } from "../../support/BetaMatrixHarness.js";

const PREFS_KEY = "portable-devshell:web:conversation-preferences:v1";
const activeLastAccessedAt = new Date(Date.now() - 5 * 60 * 1_000).toISOString();

const baseInstances = [
    {
        enabled: true,
        mcpEnabled: true,
        name: "alpha",
        snapshot: {
            connectionState: "connected",
            daemonState: "running",
            lastSeq: 1,
            name: asInstanceName("alpha"),
            ready: true,
            status: "ready",
        },
    },
];

const commentEntry = (
    id: string,
    ctxId: string,
    text: string,
    createdAt = "2026-09-02T10:00:00Z",
    extra: Record<string, unknown> = {},
) => ({
    createdAt,
    ctxId,
    id,
    kind: "comment" as const,
    status: "delivered" as const,
    text,
    ...extra,
});

const baseMessageEntries = [
    commentEntry("comment-1", "ctx-old-active", "Check the route model."),
    {
        callId: "report-1",
        createdAt: "2026-09-02T10:01:00Z",
        ctxId: "ctx-old-active",
        id: "report-1",
        kind: "report" as const,
        text: "Route model is now green.",
    },
];

const baseMessages = [
    {
        createdAt: "2026-09-02T10:00:00Z",
        ctxId: "ctx-old-active",
        id: "comment-1",
        instance: "alpha",
        status: "delivered" as const,
        text: "Check the route model.",
    },
];

const state: WebState = { operations: {} };

const alphaContext = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
    createdAt: "2026-09-01T00:00:00Z",
    ctxId: "ctx-old-active",
    environments: [{ instance: "alpha", workspace: "/work/portable-devshell" }],
    expiresAt: "2026-10-01T00:00:00Z",
    lastAccessedAt: activeLastAccessedAt,
    principal: "client-alpha",
    status: "active",
    ...overrides,
});

function alphaDomains(): WebTestDomains {
    const domains = new WebTestDomains();
    domains.setInstances(baseInstances);
    domains.setContexts([alphaContext()]);
    domains.setMessageHistory("alpha", baseMessageEntries);
    domains.setMessages("alpha", baseMessages);
    return domains;
}

function twoActiveDomains(): WebTestDomains {
    const domains = new WebTestDomains();
    const firstAt = new Date(Date.now() - 20 * 60 * 1_000).toISOString();
    const secondAt = new Date(Date.now() - 10 * 60 * 1_000).toISOString();
    domains.setInstances(baseInstances);
    domains.setContexts([
        alphaContext({ createdAt: firstAt, ctxId: "ctx-first", lastAccessedAt: firstAt }),
        alphaContext({ createdAt: secondAt, ctxId: "ctx-second", lastAccessedAt: secondAt }),
    ]);
    domains.setMessageHistory("alpha", [
        commentEntry(
            "first-comment",
            "ctx-first",
            "Investigate the first regression in Audit.",
            firstAt,
        ),
        commentEntry("second-comment", "ctx-second", "Review the Messages navigation.", secondAt),
    ]);
    return domains;
}

const projection = (domains: WebTestDomains) => ({
    contexts: domains.context.state.contexts,
    instances: domains.instances.state.instances,
    messages: domains.messages.state,
});

const webStore = (domains: WebTestDomains) => new WebStore(domains.domains);

const messageStore = (overrides: Record<string, unknown> = {}): WebStore =>
    ({
        queueContextMessage: vi.fn(async () => true),
        refreshMessages: vi.fn(async () => undefined),
        state,
        subscribe: vi.fn(() => () => undefined),
        updateMessagePreferences: vi.fn(async () => true),
        ...overrides,
    }) as unknown as WebStore;

type MessagesRoute = Extract<WebRoute, { page: "messages" }>;

const threadRoute: MessagesRoute = {
    page: "messages",
    view: "thread",
    instance: "alpha",
    ctxId: "ctx-old-active",
};
const contextsRoute: MessagesRoute = { page: "messages", view: "contexts" };

const messagesElement = (
    domains: WebTestDomains,
    route: MessagesRoute,
    store: WebStore,
    navigate: (route: WebRoute) => void = vi.fn(),
): ReactElement =>
    withWebDomains(
        domains,
        <Messages navigate={navigate} route={route} store={store} />,
    ) as ReactElement;

async function renderMessages(
    domains: WebTestDomains,
    route: MessagesRoute,
    store: WebStore,
    navigate: (route: WebRoute) => void = vi.fn(),
) {
    const view = render(messagesElement(domains, route, store, navigate));
    await act(async () => undefined);
    return view;
}

function patchPreferences(domains: WebTestDomains, patch: Record<string, unknown>) {
    domains.messagePreferences.patch({
        preferences: { ...domains.messagePreferences.state.preferences, ...patch },
    });
}

function mockScopedContext(
    domains: WebTestDomains,
    entries: readonly unknown[],
    historyBefore: string,
) {
    return vi.spyOn(domains.messages, "loadContext").mockImplementation(async (instance, ctxId) => {
        domains.messages.patch({
            context: {
                instance,
                ctxId,
                entries,
                historyBefore,
                historyExhausted: false,
                loading: false,
            },
        });
    });
}

function withPatchedProperty<T extends object, K extends keyof T>(
    target: T,
    key: K,
    value: T[K],
    run: () => Promise<void> | void,
) {
    const original = Object.getOwnPropertyDescriptor(target, key);
    Object.defineProperty(target, key, { configurable: true, value });
    const restore = () => {
        if (original === undefined) Reflect.deleteProperty(target, key);
        else Object.defineProperty(target, key, original);
    };
    const result = run();
    if (result && typeof (result as Promise<void>).finally === "function") {
        return (result as Promise<void>).finally(restore);
    }
    restore();
    return result;
}

const btn = (name: string | RegExp) => screen.getByRole("button", { name });
const queryBtn = (name: string | RegExp) => screen.queryByRole("button", { name });
const composerInput = () => screen.getByRole("textbox", { name: "Comment" });

function submitComment(text: string) {
    const composer = composerInput();
    fireEvent.change(composer, { target: { value: text } });
    fireEvent.submit(composer.closest("form")!);
    return composer;
}

function addControl(name: RegExp) {
    fireEvent.click(btn("Add message control"));
    fireEvent.click(btn(name));
}

function openRowActions(pattern: RegExp) {
    const row = btn(pattern).closest(".message-row")!;
    const trigger = within(row).getByRole("button", { name: "Message actions" });
    fireEvent.click(trigger);
    return { row, trigger };
}

describe("Messages", () => {
    afterEach(() => {
        vi.restoreAllMocks();
        localStorage.clear();
        vi.useRealTimers();
    });

    it("restores text and controls on A→B→A and protects a newer A draft from a late queue result", async () => {
        const domains = twoActiveDomains();
        const request = deferred<boolean>();
        const queue = vi.fn(() => request.promise);
        const store = messageStore({ queueContextMessage: queue });
        const a = { ...threadRoute, ctxId: "ctx-first" };
        const b = { ...threadRoute, ctxId: "ctx-second" };
        const view = await renderMessages(domains, a, store);
        fireEvent.change(screen.getByLabelText("Comment"), { target: { value: "Draft A" } });
        addControl(/^Push/u);
        fireEvent.click(btn("Send Comment"));
        view.rerender(messagesElement(domains, b, store));
        expect(screen.getByLabelText("Comment")).toHaveValue("");
        fireEvent.change(screen.getByLabelText("Comment"), { target: { value: "Draft B" } });
        view.rerender(messagesElement(domains, a, store));
        expect(screen.getByLabelText("Comment")).toHaveValue("Draft A");
        expect(screen.getByText("#push")).toBeInTheDocument();
        fireEvent.change(screen.getByLabelText("Comment"), { target: { value: "Newer A" } });
        await act(async () => request.resolve(true));
        expect(screen.getByLabelText("Comment")).toHaveValue("Newer A");
        view.rerender(messagesElement(domains, b, store));
        expect(screen.getByLabelText("Comment")).toHaveValue("Draft B");
        view.rerender(messagesElement(domains, a, store));
        expect(screen.getByLabelText("Comment")).toHaveValue("Newer A");
        fireEvent.click(btn("Send Comment"));
        await waitFor(() => expect(screen.getByLabelText("Comment")).toHaveValue(""));
        expect(queue).toHaveBeenLastCalledWith("alpha", "ctx-first", "#push Newer A");
        view.rerender(messagesElement(domains, b, store));
        expect(screen.getByLabelText("Comment")).toHaveValue("Draft B");
    });

    it("clears a previous Load older failure on successful retry", async () => {
        const domains = alphaDomains();
        mockScopedContext(domains, baseMessageEntries, "comment-1");
        const older = vi
            .spyOn(domains.messages, "loadOlderContext")
            .mockRejectedValueOnce(new Error("Page temporarily unavailable"))
            .mockResolvedValueOnce(1);
        await renderMessages(domains, threadRoute, messageStore());
        fireEvent.click(btn("Load older Comments and Reports"));
        expect(await screen.findByRole("alert")).toHaveTextContent("Page temporarily unavailable");
        fireEvent.click(btn("Load older Comments and Reports"));
        await waitFor(() => expect(older).toHaveBeenCalledTimes(2));
        expect(screen.queryByText("Page temporarily unavailable")).not.toBeInTheDocument();
    });

    it("shows asynchronous delivery error and failure time after a Comment was queued", async () => {
        const domains = alphaDomains();
        await renderMessages(domains, threadRoute, messageStore());
        fireEvent.change(screen.getByLabelText("Comment"), {
            target: { value: "Queued successfully" },
        });
        fireEvent.click(btn("Send Comment"));
        await screen.findByText("Message queued.");
        const failedAt = "2026-09-02T10:02:00Z";
        const failed = {
            ...baseMessageEntries[0]!,
            status: "failed",
            text: "Queued successfully",
            error: "Context has been disabled",
            failedAt,
        };
        act(() =>
            domains.messages.patch({
                context: { ...domains.messages.state.context, entries: [failed] },
            }),
        );
        const error = within(screen.getByRole("log")).getByRole("alert");
        expect(error).toHaveTextContent("Context has been disabled");
        expect(error).toHaveTextContent("A disabled Context requires a new Context");
        expect(error.querySelector("time")).toHaveAttribute("datetime", failedAt);
        expect(selectWebMessageEntries(projection(domains), "alpha", "ctx-old-active")[0]).toEqual(
            expect.objectContaining({ error: "Context has been disabled", failedAt }),
        );
    });

    it("reads Context history instead of the bounded Instance preview and offers older pages", async () => {
        const domains = alphaDomains();
        domains.setMessageHistory("alpha", [
            commentEntry(
                "recent",
                "ctx-unrelated",
                "Other Context preview",
                "2026-09-02T11:00:00Z",
            ),
        ]);
        const loadContext = mockScopedContext(
            domains,
            [commentEntry("older", "ctx-old-active", "Scoped old Comment", "2026-09-02T09:00:00Z")],
            "older",
        );
        const loadOlder = vi.spyOn(domains.messages, "loadOlderContext").mockResolvedValue(0);
        await renderMessages(domains, threadRoute, webStore(domains));
        expect(loadContext).toHaveBeenCalledWith(
            "alpha",
            "ctx-old-active",
            expect.any(AbortSignal),
        );
        expect(screen.getByText("Scoped old Comment")).toBeInTheDocument();
        expect(screen.queryByText("Other Context preview")).not.toBeInTheDocument();
        fireEvent.click(btn("Load older Comments and Reports"));
        await waitFor(() => expect(loadOlder).toHaveBeenCalledWith("alpha", "ctx-old-active"));
    });

    it("keeps only sessions active within the last 30 minutes", () => {
        const now = Date.parse("2026-09-02T10:05:00Z");
        const domains = alphaDomains();
        expect(selectWebMessageSessions(projection(domains), now)).toEqual([
            expect.objectContaining({
                ctxId: "ctx-old-active",
                instance: "alpha",
                status: "active",
                title: "Check the route model.",
            }),
        ]);
        domains.setContexts([alphaContext({ lastAccessedAt: "2026-09-02T09:20:00Z" })]);
        domains.setMessageHistory("alpha", []);
        domains.setMessages("alpha", []);
        expect(selectWebMessageSessions(projection(domains), now)).toEqual([]);
    });

    it("partitions loaded messages into active and history sessions", () => {
        const now = Date.parse("2026-09-02T10:05:00Z");
        const domains = alphaDomains();
        domains.setContexts([alphaContext({ lastAccessedAt: "2026-09-02T10:00:00Z" })]);
        domains.setMessageHistory("alpha", [
            ...baseMessageEntries,
            commentEntry(
                "comment-history",
                "ctx-history",
                "Older message.",
                "2026-09-02T09:00:00Z",
            ),
        ]);
        expect(selectWebMessageSessions(projection(domains), now).map((s) => s.ctxId)).toEqual([
            "ctx-old-active",
        ]);
        expect(
            selectWebMessageHistorySessions(projection(domains), now).map((s) => s.ctxId),
        ).toEqual(["ctx-history"]);
    });

    it("uses the first Comment as the message summary and keeps positions stable as activity changes", () => {
        const now = Date.parse("2026-09-02T10:05:00Z");
        const domains = alphaDomains();
        domains.setContexts([
            alphaContext({
                createdAt: "2026-09-02T09:00:00Z",
                ctxId: "ctx-first",
                lastAccessedAt: "2026-09-02T10:04:00Z",
            }),
            alphaContext({
                createdAt: "2026-09-02T09:30:00Z",
                ctxId: "ctx-second",
                lastAccessedAt: "2026-09-02T10:03:00Z",
            }),
        ]);
        domains.setMessages("alpha", []);
        domains.setMessageHistory("alpha", [
            commentEntry(
                "first-comment",
                "ctx-first",
                "Investigate the first regression in Audit.",
                "2026-09-02T09:00:00Z",
            ),
            {
                createdAt: "2026-09-02T10:04:00Z",
                ctxId: "ctx-first",
                id: "first-report",
                kind: "report",
                text: "A later report must not move this message.",
            },
            commentEntry(
                "second-comment",
                "ctx-second",
                "Review the Messages navigation.",
                "2026-09-02T09:30:00Z",
            ),
        ]);
        expect(
            selectWebMessageSessions(projection(domains), now).map(({ ctxId, title }) => ({
                ctxId,
                title,
            })),
        ).toEqual([
            { ctxId: "ctx-second", title: "Review the Messages navigation." },
            { ctxId: "ctx-first", title: "Investigate the first regression in Audit." },
        ]);
    });

    it("projects canonical Message entries into one chronological message", () => {
        const domains = alphaDomains();
        expect(selectWebMessageEntries(projection(domains), "alpha", "ctx-old-active")).toEqual([
            expect.objectContaining({ kind: "comment", text: "Check the route model." }),
            expect.objectContaining({ kind: "report", text: "Route model is now green." }),
        ]);
    });

    it("exports the current message as readable Markdown", () => {
        const domains = alphaDomains();
        expect(
            buildMessageMarkdown({
                ctxId: "ctx-old-active",
                entries: selectWebMessageEntries(projection(domains), "alpha", "ctx-old-active"),
                instance: "alpha",
                title: "portable-devshell",
            }),
        ).toBe(
            [
                "# portable-devshell",
                "",
                "- Instance: `alpha`",
                "- Context: `ctx-old-active`",
                "- Exported messages: 2",
                "- Range: complete available Context history.",
                "",
                "## You",
                "",
                "_2026-09-02T10:00:00Z_",
                "",
                "Check the route model.",
                "",
                "## Agent",
                "",
                "_2026-09-02T10:01:00Z_",
                "",
                "Route model is now green.",
                "",
            ].join("\n"),
        );
    });

    it("downloads the current message from the composer", async () => {
        const createObjectURL = vi.fn(() => "blob:message");
        const revokeObjectURL = vi.fn();
        const click = vi
            .spyOn(HTMLAnchorElement.prototype, "click")
            .mockImplementation(function () {
                expect(this.download).toBe("Check-the-route-model.-alpha-ctx-old-active.md");
                expect(this.href).toBe("blob:message");
            });
        await withPatchedProperty(URL, "createObjectURL", createObjectURL, () =>
            withPatchedProperty(URL, "revokeObjectURL", revokeObjectURL, async () => {
                const domains = alphaDomains();
                await renderMessages(domains, threadRoute, webStore(domains));
                fireEvent.click(btn(/^Export Markdown/u));
                await waitFor(() => expect(createObjectURL).toHaveBeenCalledTimes(1));
                expect(createObjectURL.mock.calls[0]?.[0]).toBeInstanceOf(Blob);
                expect(revokeObjectURL).toHaveBeenCalledWith("blob:message");
                expect(click).toHaveBeenCalledTimes(1);
            }),
        );
        click.mockRestore();
    });

    it("renders message history, a floating Comment composer, and deep-links to Audit", async () => {
        const domains = alphaDomains();
        const queueContextMessage = vi.spyOn(domains.messages, "queue");
        await renderMessages(domains, threadRoute, webStore(domains));

        const history = screen.getByRole("log", { name: "Message history" });
        expect(history).toHaveTextContent("Check the route model.");
        expect(history).toHaveTextContent("Route model is now green.");
        const composer = composerInput();
        expect(composer.closest("form")).toHaveClass("messages-composer");
        expect(btn(/^Export Markdown/u)).toBeEnabled();
        fireEvent.click(btn("Open messages"));
        expect(document.querySelector(".messages-sidebar")).toHaveClass("open");
        fireEvent.focus(composer);
        expect(document.querySelector(".messages-sidebar")).not.toHaveClass("open");
        submitComment("Continue from Messages.");
        await waitFor(() =>
            expect(queueContextMessage).toHaveBeenCalledExactlyOnceWith(
                "alpha",
                "ctx-old-active",
                "Continue from Messages.",
                expect.any(AbortSignal),
            ),
        );
        expect(within(composer.closest("form")!).getByRole("status")).toHaveTextContent(
            "Message queued.",
        );
        expect(screen.getByRole("link", { name: "Open in Audit" })).toHaveAttribute(
            "href",
            "#/audit/context/alpha/ctx-old-active",
        );
    });

    it("adds text directives from the composer control menu without structured message metadata", async () => {
        const domains = alphaDomains();
        const queueContextMessage = vi.spyOn(domains.messages, "queue");
        await renderMessages(domains, threadRoute, webStore(domains));
        const composer = composerInput();
        fireEvent.click(btn("Add message control"));
        expect(btn(/^Push/u)).toBeEnabled();
        expect(btn(/^Stop/u)).toBeEnabled();
        expect(btn(/^Resume/u)).toBeEnabled();
        fireEvent.click(btn(/^Push/u));
        expect(within(composer.closest("form")!).getByText("#push")).toBeVisible();
        submitComment("Answer before continuing.");
        await waitFor(() =>
            expect(queueContextMessage).toHaveBeenCalledExactlyOnceWith(
                "alpha",
                "ctx-old-active",
                "#push Answer before continuing.",
                expect.any(AbortSignal),
            ),
        );
    });

    it("can send #stop and #resume as standalone text controls", async () => {
        const domains = alphaDomains();
        const queueContextMessage = vi.spyOn(domains.messages, "queue");
        await renderMessages(domains, threadRoute, webStore(domains));
        const form = composerInput().closest("form")!;
        for (const [idx, [label, directive]] of [
            [/^Stop/u, "#stop"],
            [/^Resume/u, "#resume"],
        ].entries()) {
            addControl(label as RegExp);
            fireEvent.submit(form);
            await waitFor(() =>
                expect(queueContextMessage).toHaveBeenNthCalledWith(
                    idx + 1,
                    "alpha",
                    "ctx-old-active",
                    directive,
                    expect.any(AbortSignal),
                ),
            );
        }
    });

    it("preserves a newer draft and control while the previous message is being queued", async () => {
        const domains = alphaDomains();
        const request = deferred<Awaited<ReturnType<typeof domains.messages.queue>>>();
        let signal!: AbortSignal;
        const queueContextMessage = vi
            .spyOn(domains.messages, "queue")
            .mockImplementation((_i, _c, _t, requestSignal?: AbortSignal) => {
                signal = requestSignal!;
                return request.promise;
            });
        await renderMessages(domains, threadRoute, webStore(domains));
        const composer = submitComment("Message A");
        expect(queueContextMessage).toHaveBeenCalledExactlyOnceWith(
            "alpha",
            "ctx-old-active",
            "Message A",
            expect.any(AbortSignal),
        );
        expect(signal.aborted).toBe(false);
        expect(composer).toBeEnabled();
        expect(btn("Send Comment")).toBeDisabled();
        fireEvent.change(composer, { target: { value: "Draft B" } });
        addControl(/StopStop model/u);
        await act(async () => request.resolve({ ...baseMessages[0]!, text: "Message A" }));
        expect(signal.aborted).toBe(false);
        expect(composer).toHaveValue("Draft B");
        expect(screen.getByText("#stop")).toBeInTheDocument();
    });

    it("shows history load failure without claiming the thread is empty", async () => {
        const domains = alphaDomains();
        domains.setMessageHistory("alpha", []);
        domains.messages.patch({
            failures: { "message-history:alpha": new Error("History unavailable") },
        });
        await renderMessages(domains, threadRoute, messageStore());
        expect(within(screen.getByRole("log")).getByRole("alert")).toHaveTextContent(
            "History unavailable",
        );
        expect(screen.queryByText("No Comments or Reports yet.")).not.toBeInTheDocument();
    });

    it("shows a send failure next to the composer and preserves the draft", async () => {
        const store = messageStore({
            queueContextMessage: vi.fn(async () => false),
            state: { ...state, error: "Control connection was lost." },
        });
        await renderMessages(alphaDomains(), threadRoute, store);
        const composer = submitComment("Keep this draft.");
        const error = await within(composer.closest("form")!).findByRole("alert");
        expect(error).toHaveTextContent("Control connection was lost.");
        expect(composer).toHaveValue("Keep this draft.");
    });

    it("scrolls to the newest message whenever a message is entered or switched", async () => {
        const scrollIntoView = vi.fn();
        await withPatchedProperty(Element.prototype, "scrollIntoView", scrollIntoView, async () => {
            const domains = alphaDomains();
            const store = webStore(domains);
            const view = await renderMessages(domains, threadRoute, store);
            await waitFor(() => expect(scrollIntoView).toHaveBeenCalled());
            const initialCalls = scrollIntoView.mock.calls.length;
            view.rerender(messagesElement(domains, { ...threadRoute, ctxId: "ctx-second" }, store));
            await act(async () => undefined);
            await waitFor(() =>
                expect(scrollIntoView.mock.calls.length).toBeGreaterThan(initialCalls),
            );
        });
    });

    it.each([
        {
            name: "keeps the floating composer writable when the Context registry record is absent",
            contexts: [] as Record<string, unknown>[],
            text: "Still writable.",
            checkEnabled: true,
        },
        {
            name: "keeps the floating composer writable for a disabled Context",
            contexts: [alphaContext({ status: "disabled" })],
            text: "Message after disable.",
            checkEnabled: false,
        },
    ])("$name", async ({ contexts, text, checkEnabled }) => {
        const domains = alphaDomains();
        domains.setContexts(contexts);
        const queueContextMessage = vi.spyOn(domains.messages, "queue");
        await renderMessages(domains, threadRoute, webStore(domains));
        const composer = submitComment(text);
        if (checkEnabled) expect(composer).not.toBeDisabled();
        await waitFor(() =>
            expect(queueContextMessage).toHaveBeenCalledExactlyOnceWith(
                "alpha",
                "ctx-old-active",
                text,
                expect.any(AbortSignal),
            ),
        );
    });

    it("uses the two-line drawer trigger, closes it on selection, and restores focus", async () => {
        const navigate = vi.fn();
        const domains = alphaDomains();
        const view = await renderMessages(domains, contextsRoute, webStore(domains), navigate);
        expect(view.container.querySelector(".messages-sidebar")).not.toHaveClass("open");
        const trigger = btn("Open messages");
        fireEvent.click(trigger);
        expect(view.container.querySelector(".messages-sidebar")).toHaveClass("open");
        fireEvent.click(btn(/Check the route model/u));
        expect(navigate).toHaveBeenCalledWith(threadRoute);
        expect(view.container.querySelector(".messages-sidebar")).not.toHaveClass("open");
        await waitFor(() => expect(trigger).toHaveFocus());
    });

    it("renames a message through server preferences and restores it in a new browser", async () => {
        localStorage.clear();
        const domains = twoActiveDomains();
        const update = vi.spyOn(domains.messagePreferences, "update");
        const first = await renderMessages(domains, contextsRoute, webStore(domains));

        fireEvent.doubleClick(btn(/Review the Messages navigation/u));
        fireEvent.change(screen.getByLabelText("Message title"), {
            target: { value: "Messages navigation review" },
        });
        fireEvent.click(btn("Save title"));
        await waitFor(() =>
            expect(update).toHaveBeenNthCalledWith(
                2,
                { titles: { "alpha\u0000ctx-second": "Messages navigation review" } },
                expect.any(AbortSignal),
            ),
        );

        first.unmount();
        patchPreferences(domains, {
            titles: { "alpha\u0000ctx-second": "Messages navigation review" },
        });
        await renderMessages(domains, contextsRoute, webStore(domains));
        expect(btn(/Messages navigation review/u)).toBeInTheDocument();
        expect(localStorage.getItem(PREFS_KEY)).toBeNull();
    });

    it("persists manual ordering through server preferences instead of browser storage", async () => {
        localStorage.clear();
        const domains = twoActiveDomains();
        const update = vi.spyOn(domains.messagePreferences, "update");
        const first = await renderMessages(domains, contextsRoute, webStore(domains));
        const list = screen.getByRole("navigation", { name: "Messages" });
        const rows = list.querySelectorAll<HTMLElement>(".message-row");
        expect(rows).toHaveLength(2);
        expect(rows[0]).toHaveTextContent("Review the Messages navigation.");
        expect(rows[1]).toHaveTextContent("Investigate the first regression in Audit.");
        expect(queryBtn(/Move .* up/u)).not.toBeInTheDocument();
        expect(queryBtn(/Move .* down/u)).not.toBeInTheDocument();
        expect(queryBtn(/Rename ctx-/u)).not.toBeInTheDocument();

        const handles = list.querySelectorAll<HTMLElement>(".message-drag-handle");
        withPatchedProperty(
            document,
            "elementFromPoint",
            vi.fn(() => rows[0]!),
            () => {
                fireEvent.pointerDown(handles[1]!, { button: 0, pointerId: 7 });
                fireEvent.pointerUp(handles[1]!, { clientX: 10, clientY: 10, pointerId: 7 });
            },
        );
        const expectedOrder = {
            "/work/portable-devshell": ["alpha\u0000ctx-first", "alpha\u0000ctx-second"],
        };
        await waitFor(() =>
            expect(update).toHaveBeenNthCalledWith(
                2,
                { orderByWorkspace: expectedOrder },
                expect.any(AbortSignal),
            ),
        );
        expect(list.querySelectorAll<HTMLElement>(".message-row")[0]).toHaveTextContent(
            "Investigate the first regression in Audit.",
        );

        first.unmount();
        patchPreferences(domains, {
            orderByWorkspace: expectedOrder,
            workspaceOrder: ["/work/portable-devshell"],
        });
        await renderMessages(domains, contextsRoute, webStore(domains));
        expect(
            screen
                .getByRole("navigation", { name: "Messages" })
                .querySelectorAll<HTMLElement>(".message-row")[0],
        ).toHaveTextContent("Investigate the first regression in Audit.");
        expect(localStorage.getItem(PREFS_KEY)).toBeNull();
    });

    it("soft-hides messages and whole projects and restores them from Hidden", async () => {
        const domains = twoActiveDomains();
        const update = vi.spyOn(domains.messagePreferences, "update");
        const navigate = vi.fn();
        await renderMessages(domains, contextsRoute, webStore(domains), navigate);

        const reviewRow = btn(/Review the Messages navigation/u).closest(".message-row")!;
        fireEvent.click(within(reviewRow).getByRole("button", { name: "Hide message" }));
        await waitFor(() =>
            expect(update).toHaveBeenNthCalledWith(
                2,
                { hiddenContexts: { "ctx-second": true } },
                expect.any(AbortSignal),
            ),
        );
        expect(queryBtn(/Review the Messages navigation/u)).not.toBeInTheDocument();

        fireEvent.click(btn("Hidden"));
        const hiddenReviewRow = btn(/Review the Messages navigation/u).closest(".message-row")!;
        fireEvent.click(within(hiddenReviewRow).getByRole("button", { name: "Restore message" }));
        await waitFor(() =>
            expect(update).toHaveBeenNthCalledWith(
                3,
                { hiddenContexts: { "ctx-second": null } },
                expect.any(AbortSignal),
            ),
        );

        fireEvent.click(btn("Current"));
        fireEvent.click(
            within(screen.getByRole("group", { name: "portable-devshell" })).getByRole("button", {
                name: "Hide project",
            }),
        );
        await waitFor(() =>
            expect(update).toHaveBeenNthCalledWith(
                4,
                { hiddenContexts: { "ctx-first": true, "ctx-second": true } },
                expect.any(AbortSignal),
            ),
        );
        expect(queryBtn(/Investigate the first regression/u)).not.toBeInTheDocument();
        expect(navigate).not.toHaveBeenCalled();
    });

    it("uses server titles and ordering rather than retired browser preferences", async () => {
        const domains = twoActiveDomains();
        patchPreferences(domains, { titles: { "alpha\u0000ctx-second": "Server title" } });
        const stale = JSON.stringify({
            titles: { "alpha\u0000ctx-second": "Legacy title" },
            workspaceOrder: ["/work/retired"],
        });
        localStorage.setItem(PREFS_KEY, stale);
        const update = vi.spyOn(domains.messagePreferences, "update");

        await renderMessages(domains, contextsRoute, webStore(domains));

        expect(btn(/Server title/u)).toBeInTheDocument();
        expect(queryBtn(/Legacy title/u)).not.toBeInTheDocument();
        await waitFor(() =>
            expect(domains.messagePreferences.state.preferences.workspaceOrder).toContain(
                "/work/portable-devshell",
            ),
        );
        expect(update).not.toHaveBeenCalledWith(
            expect.objectContaining({ titles: { "alpha\u0000ctx-second": "Legacy title" } }),
            expect.any(AbortSignal),
        );
        expect(localStorage.getItem(PREFS_KEY)).toBe(stale);
    });

    it("ignores retired browser hidden-context preferences instead of importing them to the server", async () => {
        const domains = twoActiveDomains();
        const stale = JSON.stringify({
            hiddenContexts: { "ctx-first": true, "ctx-second": true },
            titles: { "alpha\u0000ctx-second": "Legacy title" },
        });
        localStorage.setItem(PREFS_KEY, stale);
        const update = vi.spyOn(domains.messagePreferences, "update");

        await renderMessages(domains, contextsRoute, webStore(domains));

        expect(btn(/Investigate the first regression/u)).toBeInTheDocument();
        expect(btn(/Review the Messages navigation/u)).toBeInTheDocument();
        expect(update).not.toHaveBeenCalledWith(
            expect.objectContaining({ hiddenContexts: { "ctx-first": true, "ctx-second": true } }),
            expect.any(AbortSignal),
        );
        expect(localStorage.getItem(PREFS_KEY)).toBe(stale);
    });

    it("discovers new server ordering entries without pruning unloaded workspaces or overwriting existing order", async () => {
        const domains = twoActiveDomains();
        domains.messagePreferences.patch({
            preferences: {
                hiddenContexts: {},
                orderByWorkspace: {
                    "/work/portable-devshell": ["alpha\u0000ctx-first"],
                    "/work/hidden": ["beta\u0000ctx-hidden"],
                },
                titles: {},
                version: 1,
                workspaceOrder: ["/work/hidden", "/work/portable-devshell"],
            },
        });
        const update = vi.spyOn(domains.messagePreferences, "update");

        await renderMessages(domains, contextsRoute, webStore(domains));

        await waitFor(() =>
            expect(update).toHaveBeenCalledExactlyOnceWith(
                {
                    ifMissing: true,
                    orderByWorkspace: {
                        "/work/portable-devshell": [
                            "alpha\u0000ctx-second",
                            "alpha\u0000ctx-first",
                        ],
                    },
                },
                expect.any(AbortSignal),
            ),
        );
        expect(update).not.toHaveBeenCalledWith(
            expect.objectContaining({ workspaceOrder: ["/work/portable-devshell"] }),
            expect.any(AbortSignal),
        );
    });

    it("keeps an idle Current message in place until the user archives idle messages", async () => {
        const domains = twoActiveDomains();
        const store = webStore(domains);
        const view = await renderMessages(domains, contextsRoute, store);
        expect(btn(/Investigate the first regression/u)).toBeInTheDocument();

        const idleAt = new Date(Date.now() - 2 * 60 * 60 * 1_000).toISOString();
        domains.setContexts(
            domains.context.state.contexts.map((c) => ({ ...c, lastAccessedAt: idleAt })),
        );
        domains.setMessageHistory(
            "alpha",
            domains.messages.state.instances.alpha.entries.map((e) => ({
                ...e,
                createdAt: idleAt,
            })),
        );
        view.rerender(messagesElement(domains, contextsRoute, store));
        await act(async () => undefined);

        expect(btn(/Investigate the first regression/u)).toHaveTextContent("idle");
        fireEvent.click(btn("Clear idle from Current"));
        expect(queryBtn(/Investigate the first regression/u)).not.toBeInTheDocument();
        fireEvent.click(btn("History"));
        fireEvent.click(btn(/portable-devshell/u));
        expect(btn(/Investigate the first regression/u)).toBeInTheDocument();
    });

    it("refreshes Context activity and ages Current messages every 20 seconds", async () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date("2026-09-22T10:00:00.000Z"));
        const domains = twoActiveDomains();
        const almostIdleAt = new Date(Date.now() - 30 * 60 * 1_000 + 10_000).toISOString();
        domains.setContexts(
            domains.context.state.contexts.map((c) =>
                c.ctxId === "ctx-first"
                    ? { ...c, createdAt: almostIdleAt, lastAccessedAt: almostIdleAt }
                    : c,
            ),
        );
        domains.setMessageHistory(
            "alpha",
            domains.messages.state.instances.alpha.entries.map((e) =>
                e.ctxId === "ctx-first" ? { ...e, createdAt: almostIdleAt } : e,
            ),
        );
        await renderMessages(domains, contextsRoute, webStore(domains));
        const contextRefresh = vi.spyOn(domains.context, "refresh");
        const message = btn(/Investigate the first regression/u);
        expect(message).toHaveTextContent("active");

        await act(async () => {
            await vi.advanceTimersByTimeAsync(20_000);
        });

        expect(contextRefresh).toHaveBeenCalledOnce();
        expect(message).toHaveTextContent("idle");
    });

    it("closes the message control disclosure with Escape and restores focus", async () => {
        const domains = alphaDomains();
        await renderMessages(domains, threadRoute, webStore(domains));
        const trigger = btn("Add message control");
        fireEvent.click(trigger);
        expect(screen.getByLabelText("Message controls")).toBeInTheDocument();
        fireEvent.keyDown(document, { key: "Escape" });
        expect(screen.queryByLabelText("Message controls")).not.toBeInTheDocument();
        await waitFor(() => expect(trigger).toHaveFocus());
    });

    it("switches the sidebar between active and history messages", async () => {
        const domains = alphaDomains();
        domains.setMessageHistory("alpha", [
            ...baseMessageEntries,
            commentEntry(
                "comment-history",
                "ctx-history",
                "Historical message.",
                "2026-09-01T08:00:00Z",
            ),
        ]);
        await renderMessages(domains, contextsRoute, webStore(domains));

        const active = btn("Current");
        const history = btn("History");
        expect(active.closest(".messages-sidebar-heading")).not.toBeNull();
        expect(history.closest(".messages-sidebar-heading")).not.toBeNull();
        expect(active).toHaveAttribute("aria-pressed", "true");
        expect(history).toHaveAttribute("aria-pressed", "false");
        expect(btn(/Check the route model/u)).toBeInTheDocument();
        expect(queryBtn(/Historical message/u)).not.toBeInTheDocument();

        fireEvent.click(history);
        expect(active).toHaveAttribute("aria-pressed", "false");
        expect(history).toHaveAttribute("aria-pressed", "true");
        expect(queryBtn(/Check the route model/u)).not.toBeInTheDocument();
        fireEvent.click(btn(/alpha/u));
        expect(btn(/Historical message/u)).toBeInTheDocument();
    });

    it("groups history messages by workspace and lets each workspace collapse", async () => {
        const expired = (ctxId: string, workspace: string, day: string, hour: string) =>
            alphaContext({
                createdAt: `${day}T0${hour}:00:00Z`,
                ctxId,
                environments: [{ instance: "alpha", workspace }],
                expiresAt: `${day}T0${Number(hour) + 1}:00:00Z`,
                lastAccessedAt: `${day}T0${hour}:20:00Z`,
                status: "expired",
            });
        const domains = alphaDomains();
        domains.setContexts([
            alphaContext(),
            expired("ctx-project-new", "/work/portable-devshell", "2026-09-01", "8"),
            expired("ctx-project-old", "/work/portable-devshell", "2026-09-01", "7"),
            expired("ctx-efilinux", "/work/efilinux", "2026-08-31", "8"),
        ]);
        const view = await renderMessages(domains, contextsRoute, webStore(domains));

        fireEvent.click(btn("History"));
        const groupLabels = () =>
            within(screen.getByRole("navigation", { name: "Messages" }))
                .getAllByRole("group")
                .map((g) => g.getAttribute("aria-label"));
        expect(groupLabels()).toEqual(["portable-devshell", "efilinux"]);
        const firstGroup = within(
            screen.getByRole("navigation", { name: "Messages" }),
        ).getAllByRole("group")[0]!;
        const portableToggle = within(firstGroup).getByRole("button", {
            name: /portable-devshell/u,
        });
        expect(portableToggle).toHaveAttribute("aria-expanded", "false");
        expect(within(firstGroup).queryByText("ctx-project-new")).not.toBeInTheDocument();
        fireEvent.click(portableToggle);
        expect(portableToggle).toHaveAttribute("aria-expanded", "true");
        expect(within(firstGroup).getAllByText(/portable-devshell · ctx-projec/u)).toHaveLength(2);

        domains.setContexts([
            expired("ctx-efilinux-newer", "/work/efilinux", "2026-09-02", "8"),
            ...domains.context.state.contexts,
        ]);
        view.rerender(messagesElement(domains, contextsRoute, webStore(domains)));
        await act(async () => undefined);
        expect(groupLabels()).toEqual(["portable-devshell", "efilinux"]);
    });

    it("renames a message from the row action menu", async () => {
        const domains = twoActiveDomains();
        const update = vi.spyOn(domains.messagePreferences, "update");
        await renderMessages(domains, contextsRoute, webStore(domains));

        const { row } = openRowActions(/Review the Messages navigation/u);
        fireEvent.click(within(row).getByRole("button", { name: "Rename" }));
        expect(screen.queryByLabelText(/^Actions for Review/u)).not.toBeInTheDocument();
        fireEvent.change(screen.getByLabelText("Message title"), {
            target: { value: "Renamed from the menu" },
        });
        fireEvent.click(btn("Save title"));
        await waitFor(() =>
            expect(update).toHaveBeenNthCalledWith(
                2,
                { titles: { "alpha\u0000ctx-second": "Renamed from the menu" } },
                expect.any(AbortSignal),
            ),
        );
    });

    it("closes the message action menu with Escape and keeps the sidebar open", async () => {
        const domains = twoActiveDomains();
        await renderMessages(domains, contextsRoute, webStore(domains));
        fireEvent.click(btn("Open messages"));
        const { trigger } = openRowActions(/Review the Messages navigation/u);
        expect(screen.getByLabelText(/^Actions for Review/u)).toBeInTheDocument();
        fireEvent.keyDown(document, { key: "Escape" });
        expect(screen.queryByLabelText(/^Actions for Review/u)).not.toBeInTheDocument();
        expect(document.querySelector(".messages-sidebar")).toHaveClass("open");
        await waitFor(() => expect(trigger).toHaveFocus());
    });

    it("reorders messages from the row action menu and disables boundary moves", async () => {
        const domains = twoActiveDomains();
        const update = vi.spyOn(domains.messagePreferences, "update");
        await renderMessages(domains, contextsRoute, webStore(domains));
        const list = screen.getByRole("navigation", { name: "Messages" });
        const rows = list.querySelectorAll<HTMLElement>(".message-row");
        expect(rows[0]).toHaveTextContent("Review the Messages navigation.");

        fireEvent.click(within(rows[0]!).getByRole("button", { name: "Message actions" }));
        expect(btn("Move up")).toBeDisabled();
        expect(btn("Move down")).toBeEnabled();
        fireEvent.keyDown(document, { key: "Escape" });

        fireEvent.click(within(rows[1]!).getByRole("button", { name: "Message actions" }));
        expect(btn("Move up")).toBeEnabled();
        expect(btn("Move down")).toBeDisabled();
        fireEvent.click(btn("Move up"));

        await waitFor(() =>
            expect(update).toHaveBeenNthCalledWith(
                2,
                {
                    orderByWorkspace: {
                        "/work/portable-devshell": [
                            "alpha\u0000ctx-first",
                            "alpha\u0000ctx-second",
                        ],
                    },
                },
                expect.any(AbortSignal),
            ),
        );
        expect(list.querySelectorAll<HTMLElement>(".message-row")[0]).toHaveTextContent(
            "Investigate the first regression in Audit.",
        );
    });

    it("shows a draft length hint only near the maximum length", async () => {
        const domains = alphaDomains();
        await renderMessages(domains, threadRoute, webStore(domains));
        const composer = composerInput();
        const form = composer.closest("form")!;
        expect(within(form).queryByText(/\d+ \/ 20000/u)).not.toBeInTheDocument();
        fireEvent.change(composer, { target: { value: "a".repeat(18_000) } });
        expect(within(form).queryByText(/\d+ \/ 20000/u)).not.toBeInTheDocument();
        fireEvent.change(composer, { target: { value: "a".repeat(18_001) } });
        expect(within(form).getByText("18001 / 20000")).toBeInTheDocument();
    });

    it("formats message timestamps compactly relative to the current date", () => {
        const now = new Date(2026, 8, 27, 12, 0, 0);
        expect(formatMessageDate("not-a-date", now)).toBe("not-a-date");
        expect(formatMessageDate(new Date(2026, 8, 27, 9, 30).toISOString(), now)).not.toMatch(
            /\d{4}/u,
        );
        expect(formatMessageDate(new Date(2026, 2, 2, 9, 30).toISOString(), now)).not.toMatch(
            /\d{4}/u,
        );
        expect(formatMessageDate(new Date(2025, 8, 27, 9, 30).toISOString(), now)).toMatch(/2025/u);
    });

    it("owns queue success in the composer and clears it after five seconds", async () => {
        const domains = alphaDomains();
        const store = webStore(domains);
        await renderMessages(domains, threadRoute, store);
        vi.useFakeTimers();
        const composer = composerInput();
        fireEvent.change(composer, { target: { value: "Queue once" } });
        await act(async () => {
            fireEvent.submit(composer.closest("form")!);
        });
        expect(screen.getAllByText("Message queued.")).toHaveLength(1);
        expect(store.state.notice).toBeUndefined();
        await act(async () => {
            await vi.advanceTimersByTimeAsync(5_000);
        });
        expect(screen.queryByText("Message queued.")).not.toBeInTheDocument();
    });
});

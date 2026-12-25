import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import {
    type TerminalAttachment,
    type TerminalAttachInput,
    type TerminalOpenInput,
    type TerminalSessionDescriptor,
    type TerminalStreamCommandIdentity,
    type TerminalStreamMessage,
    type TerminalTransport,
    type TerminalVersionedIdentity,
} from "@portable-devshell/shared";
import { describe, expect, it, vi } from "vitest";

import type { WebRoute } from "../../../src/app/Route.js";
import {
    WebTerminalConnection,
    type WebTerminalConnectionState,
} from "../../../src/view/page/terminal/Connection.js";
import { TerminalPage } from "../../../src/view/page/terminal/Page.js";
import { resolveXtermTheme } from "../../../src/view/page/terminal/XtermView.js";
import { WebTestDomains, withWebDomains } from "../../support/DomainHarness.js";

function makeSession(
    overrides: Partial<TerminalSessionDescriptor> = {},
): TerminalSessionDescriptor {
    return {
        cols: 80,
        createdAt: "2026-12-01T10:00:00Z",
        generation: 1,
        instance: "alpha",
        latestSeq: 0,
        rows: 24,
        state: "running",
        terminalId: "term-1",
        version: 1,
        ...overrides,
    };
}

class FakeTerminalStream implements TerminalAttachment {
    readonly acks: number[] = [];
    readonly controls: Array<{
        command: TerminalStreamCommandIdentity;
        takeover: boolean;
    }> = [];
    readonly inputs: Array<{
        command: TerminalStreamCommandIdentity;
        data: string;
    }> = [];
    readonly resizes: Array<{
        cols: number;
        command: TerminalStreamCommandIdentity;
        rows: number;
    }> = [];
    closed = false;

    readonly #queue: TerminalStreamMessage[] = [];
    readonly #waiters: Array<(msg: TerminalStreamMessage) => void> = [];

    push(message: TerminalStreamMessage): void {
        const waiter = this.#waiters.shift();
        if (waiter !== undefined) waiter(message);
        else this.#queue.push(message);
    }

    async next(): Promise<TerminalStreamMessage> {
        const next = this.#queue.shift();
        if (next !== undefined) return next;
        return await new Promise<TerminalStreamMessage>((resolve) => this.#waiters.push(resolve));
    }

    async ack(_identity: TerminalVersionedIdentity, throughSeq: number): Promise<void> {
        this.acks.push(throughSeq);
    }

    async sendControl(takeover: boolean, command: TerminalStreamCommandIdentity): Promise<void> {
        this.controls.push({ command, takeover });
        this.push({
            clientSeq: command.clientSeq,
            humanControl: takeover,
            kind: "controlChanged",
            session: makeSession({
                generation: command.generation,
                humanControl: takeover,
                terminalId: command.terminalId,
                version: command.version + 1,
            }),
        });
    }

    async sendInput(data: string, command: TerminalStreamCommandIdentity): Promise<void> {
        this.inputs.push({ command, data });
        this.push({
            clientSeq: command.clientSeq,
            identity: {
                generation: command.generation,
                terminalId: command.terminalId,
                version: command.version + 1,
            },
            kind: "inputAccepted",
        });
    }

    async sendResize(
        cols: number,
        rows: number,
        command: TerminalStreamCommandIdentity,
    ): Promise<void> {
        this.resizes.push({ cols, command, rows });
        this.push({
            clientSeq: command.clientSeq,
            identity: {
                generation: command.generation,
                terminalId: command.terminalId,
                version: command.version + 1,
            },
            kind: "resized",
        });
    }

    close(): void {
        if (this.closed) return;
        this.closed = true;
        this.push({ kind: "closed" });
    }
}

describe("WebTerminalConnection", () => {
    it("observes, takes control, writes input, releases control, and handles exit", async () => {
        const session = makeSession({ terminalId: "pty-1", name: "dev" });
        const stream = new FakeTerminalStream();
        const attachInputs: TerminalAttachInput[] = [];
        const transport: TerminalTransport = {
            attach: async (input) => {
                attachInputs.push(input);
                stream.push({
                    kind: "seed",
                    session,
                    snapshot: { data: "prompt$ ", seq: 1 },
                });
                return stream;
            },
            get: async () => session,
            kill: async () => ({ ...session, state: "killed" }),
            list: async () => [session],
            open: async () => session,
        };

        const chunks: string[] = [];
        const states: WebTerminalConnectionState[] = [];
        const connection = new WebTerminalConnection({
            cols: 90,
            mode: "observe",
            onData: (data) => chunks.push(data),
            onStateChange: (state) => states.push(state),
            rows: 30,
            terminalId: session.terminalId,
            transport,
        });

        await vi.waitFor(() => expect(connection.state.status).toBe("connected"));
        expect(attachInputs[0]?.takeover).toBeUndefined();
        expect(chunks.join("")).toContain("prompt$ ");

        // Observe mode blocks writes.
        connection.write("ls\r");
        await Promise.resolve();
        expect(stream.inputs).toHaveLength(0);

        // Takeover enables control mode and input.
        await connection.setControl(true);
        expect(connection.state.mode).toBe("control");
        expect(stream.controls[0]?.takeover).toBe(true);

        connection.write("echo hi\r");
        await vi.waitFor(() => expect(stream.inputs).toHaveLength(1));
        expect(stream.inputs[0]?.data).toBe("echo hi\r");

        // Release back to observe.
        await connection.setControl(false);
        expect(connection.state.mode).toBe("observe");

        // Exit updates status cleanly.
        stream.push({ event: { exitCode: 0 }, kind: "exit" });
        await vi.waitFor(() => expect(connection.state.status).toBe("exited"));
        expect(chunks.join("")).toContain("[Process exited with code 0]");
        connection.close();
    });

    it("clamps pipe tasks to read-only observe and normalizes newlines in seed and stream", async () => {
        const pipe = makeSession({
            cols: 0,
            command: "npm test",
            pty: false,
            rows: 0,
            terminalId: "pipe-1",
        });
        const stream = new FakeTerminalStream();
        const transport: TerminalTransport = {
            attach: async () => {
                stream.push({
                    kind: "seed",
                    session: pipe,
                    snapshot: { data: "line1\nline2\n", seq: 1 },
                });
                return stream;
            },
            get: async () => pipe,
            kill: async () => ({ ...pipe, state: "killed" }),
            list: async () => [pipe],
            open: async () => pipe,
        };

        const chunks: string[] = [];
        const connection = new WebTerminalConnection({
            cols: 80,
            mode: "control",
            onData: (data) => chunks.push(data),
            onStateChange: () => undefined,
            rows: 24,
            terminalId: pipe.terminalId,
            transport,
        });

        await vi.waitFor(() => expect(connection.state.status).toBe("connected"));
        expect(connection.state.mode).toBe("observe");
        expect(chunks.join("")).toBe("line1\r\nline2\r\n");

        stream.push({ frame: { data: "line3\n", seq: 2 }, kind: "output" });
        await vi.waitFor(() => expect(stream.acks).toContain(2));
        expect(chunks.join("")).toBe("line1\r\nline2\r\nline3\r\n");

        await expect(connection.setControl(true)).rejects.toThrow(/Pipe tasks are read-only/u);
        connection.close();
    });

    function reconnectFixture(attach: TerminalTransport["attach"]) {
        const session = makeSession();
        return new WebTerminalConnection({
            cols: 80,
            rows: 24,
            mode: "control",
            terminalId: session.terminalId,
            onData: vi.fn(),
            onStateChange: vi.fn(),
            transport: {
                attach,
                list: async () => [session],
                get: async () => session,
                open: async () => session,
                kill: async () => ({ ...session, state: "killed" }),
            },
        });
    }

    function flappingStream() {
        const stream = new FakeTerminalStream();
        stream.push({ kind: "seed", session: makeSession() });
        stream.push({ kind: "closed", error: new Error("socket disconnected") });
        return stream;
    }

    it("closes a reconnect attachment immediately while awaiting its seed", async ({
        onTestFinished,
    }) => {
        vi.useFakeTimers();
        onTestFinished(() => {
            vi.useRealTimers();
        });
        const waiting = new FakeTerminalStream();
        const attach = vi
            .fn<TerminalTransport["attach"]>()
            .mockResolvedValueOnce(flappingStream())
            .mockResolvedValueOnce(waiting);
        const connection = reconnectFixture(attach);
        await vi.advanceTimersByTimeAsync(500);
        expect(attach).toHaveBeenCalledTimes(2);
        connection.close();
        expect(waiting.closed).toBe(true);
        await vi.runAllTimersAsync();
        expect(connection.state.status).toBe("closed");
        expect(attach).toHaveBeenCalledTimes(2);
    });

    it("times out silent seeds within the existing retry budget", async ({ onTestFinished }) => {
        vi.useFakeTimers();
        onTestFinished(() => {
            vi.useRealTimers();
        });
        const waiting = [
            new FakeTerminalStream(),
            new FakeTerminalStream(),
            new FakeTerminalStream(),
        ];
        const attach = vi.fn<TerminalTransport["attach"]>().mockResolvedValueOnce(flappingStream());
        for (const stream of waiting) attach.mockResolvedValueOnce(stream);
        const connection = reconnectFixture(attach);
        await vi.advanceTimersByTimeAsync(100_000);
        expect(attach).toHaveBeenCalledTimes(4);
        expect(waiting.map((stream) => stream.closed)).toEqual([true, true, true]);
        expect(connection.state).toMatchObject({
            status: "error",
            error: "Terminal stream seed timeout.",
        });
        connection.close();
    });

    it("bounds repeated seed/disconnect cycles and backs off between attempts", async ({
        onTestFinished,
    }) => {
        vi.useFakeTimers({ now: 0 });
        onTestFinished(() => {
            vi.useRealTimers();
        });
        const times: number[] = [];
        const connection = reconnectFixture(async () => {
            times.push(Date.now());
            return flappingStream();
        });
        await vi.advanceTimersByTimeAsync(10_000);
        expect(times).toEqual([0, 500, 1500, 3500]);
        expect(connection.state).toMatchObject({ status: "error", error: "socket disconnected" });
        connection.close();
    });

    it("shares retries across attach and seed failures and recovers the budget after stability", async ({
        onTestFinished,
    }) => {
        vi.useFakeTimers({ now: 0 });
        onTestFinished(() => {
            vi.useRealTimers();
        });
        const broken = new FakeTerminalStream();
        broken.push({ kind: "closed", error: new Error("socket reset") });
        const stable = new FakeTerminalStream();
        stable.push({ kind: "seed", session: makeSession() });
        const attach = vi
            .fn<TerminalTransport["attach"]>()
            .mockResolvedValueOnce(flappingStream())
            .mockRejectedValueOnce(new Error("network timeout"))
            .mockResolvedValueOnce(broken)
            .mockResolvedValueOnce(stable)
            .mockRejectedValueOnce(new Error("forbidden"));
        const connection = reconnectFixture(attach);
        await vi.advanceTimersByTimeAsync(3500);
        expect(broken.closed).toBe(true);
        expect(connection.state.status).toBe("connected");
        await vi.advanceTimersByTimeAsync(5000);
        stable.push({ kind: "closed", error: new Error("socket disconnected") });
        await vi.advanceTimersByTimeAsync(500);
        expect(attach).toHaveBeenCalledTimes(5);
        expect(connection.state).toMatchObject({ status: "error", error: "forbidden" });
        connection.close();
    });

    it("automatically reconnects after a transient transport disconnect", async () => {
        const session = makeSession();
        const streams: FakeTerminalStream[] = [];
        const transport: TerminalTransport = {
            attach: async () => {
                const stream = new FakeTerminalStream();
                streams.push(stream);
                stream.push({
                    kind: "seed",
                    session,
                    snapshot: {
                        data: streams.length === 1 ? "first$ " : "reconnected$ ",
                        seq: streams.length,
                    },
                });
                return stream;
            },
            get: async () => session,
            kill: async () => ({ ...session, state: "killed" }),
            list: async () => [session],
            open: async () => session,
        };

        const chunks: string[] = [];
        const connection = new WebTerminalConnection({
            cols: 80,
            mode: "control",
            onData: (data) => chunks.push(data),
            onStateChange: () => undefined,
            rows: 24,
            terminalId: session.terminalId,
            transport,
        });

        await vi.waitFor(() => expect(connection.state.status).toBe("connected"));
        expect(streams).toHaveLength(1);

        streams[0]!.push({
            error: new Error("WebSocket transport disconnected"),
            kind: "closed",
        });

        await vi.waitFor(
            () => {
                expect(streams).toHaveLength(2);
                expect(connection.state.status).toBe("connected");
            },
            { timeout: 2_500 },
        );
        expect(chunks.join("")).toContain("reconnected$ ");
        connection.close();
    });
});

describe("TerminalPage", () => {
    function setupHarness(sessions: TerminalSessionDescriptor[]) {
        const domains = new WebTestDomains();
        domains.setInstances([
            {
                homeDirectory: "/home/dev",
                name: "alpha",
                provider: "local",
                snapshot: {
                    connectionState: "connected",
                    daemonState: "running",
                    lastSeq: 1,
                    name: "alpha",
                    ready: true,
                    status: "running",
                },
            },
        ]);

        const activeStreams: FakeTerminalStream[] = [];
        const openCalls: TerminalOpenInput[] = [];
        const killCalls: TerminalVersionedIdentity[] = [];
        const currentSessions = [...sessions];

        const transport: TerminalTransport = {
            attach: async (input) => {
                const stream = new FakeTerminalStream();
                activeStreams.push(stream);
                const found =
                    currentSessions.find((item) => item.terminalId === input.terminalId) ??
                    makeSession({ terminalId: input.terminalId });
                stream.push({
                    kind: "seed",
                    session: { ...found, humanControl: input.takeover === true },
                    snapshot: { data: `attached:${found.terminalId}\n`, seq: 1 },
                });
                return stream;
            },
            get: async (identity) =>
                currentSessions.find((item) => item.terminalId === identity.terminalId) ??
                makeSession({ terminalId: identity.terminalId }),
            kill: async (identity) => {
                killCalls.push(identity);
                const index = currentSessions.findIndex(
                    (item) => item.terminalId === identity.terminalId,
                );
                if (index >= 0) {
                    const [removed] = currentSessions.splice(index, 1);
                    return { ...removed!, state: "killed" };
                }
                return makeSession({
                    state: "killed",
                    terminalId: identity.terminalId,
                });
            },
            list: async () => [...currentSessions],
            open: async (input) => {
                openCalls.push(input);
                const created = makeSession({
                    cols: input.cols,
                    name: input.name,
                    persistent: input.persistent,
                    rows: input.rows,
                    terminalId: input.persistent
                        ? `persistent-${openCalls.length}`
                        : `shell-${openCalls.length}`,
                    workspace: input.workspace,
                });
                currentSessions.push(created);
                return created;
            },
        };
        domains.setTerminalTransport("alpha", transport);

        return {
            activeStreams,
            currentSessions,
            domains,
            killCalls,
            openCalls,
        };
    }

    it("lists PTY and pipe sessions, supports Observe -> Take control -> Release, and Pipe read-only view", async () => {
        const harness = setupHarness([
            makeSession({
                command: "bash",
                name: "agent-pty",
                terminalId: "pty-1",
                workspace: "/repo/app",
            }),
            makeSession({
                cols: 0,
                command: "pnpm test",
                name: "test-pipe",
                pty: false,
                rows: 0,
                terminalId: "pipe-1",
                workspace: "/repo/app",
            }),
        ]);
        const navigate = vi.fn();
        const route: Extract<WebRoute, { page: "terminal" }> = {
            instance: "alpha",
            page: "terminal",
            tab: "sessions",
        };

        render(withWebDomains(harness.domains, <TerminalPage navigate={navigate} route={route} />));

        await waitFor(() => expect(screen.getByText(/agent-pty/u)).toBeInTheDocument());
        expect(screen.getByText(/test-pipe/u)).toBeInTheDocument();
        expect(screen.getByText("PIPE")).toBeInTheDocument();
        expect(screen.getByText("PTY")).toBeInTheDocument();

        // Observe PTY session, then take control and release.
        fireEvent.click(screen.getByRole("button", { name: "Observe" }));
        await waitFor(() => expect(screen.getByText("OBSERVE")).toBeInTheDocument());
        expect(screen.getByText(/Read-only observe mode/u)).toBeInTheDocument();

        fireEvent.click(screen.getByRole("button", { name: "Take control" }));
        await waitFor(() => expect(screen.getByText("CONTROL")).toBeInTheDocument());
        expect(harness.activeStreams[0]?.controls[0]?.takeover).toBe(true);

        fireEvent.click(screen.getByRole("button", { name: "Release to observe" }));
        await waitFor(() => expect(screen.getByText("OBSERVE")).toBeInTheDocument());

        // Return to list and open pipe log view.
        fireEvent.click(screen.getByRole("button", { name: "Back to sessions" }));
        await waitFor(() =>
            expect(screen.getByRole("button", { name: "View log" })).toBeInTheDocument(),
        );

        fireEvent.click(screen.getByRole("button", { name: "View log" }));
        await waitFor(() =>
            expect(screen.getByText(/Read-only pipe output stream/u)).toBeInTheDocument(),
        );
        expect(screen.queryByRole("button", { name: "Take control" })).not.toBeInTheDocument();
    });

    it("creates a named persistent shell, validates invalid names, and opens an interactive instance Shell", async () => {
        const harness = setupHarness([]);
        const navigate = vi.fn();

        const { rerender } = render(
            withWebDomains(
                harness.domains,
                <TerminalPage
                    navigate={navigate}
                    route={{
                        instance: "alpha",
                        page: "terminal",
                        tab: "sessions",
                    }}
                />,
            ),
        );

        await waitFor(() =>
            expect(screen.getByText(/No running terminal or task sessions/u)).toBeInTheDocument(),
        );

        const nameInput = screen.getByLabelText("New persistent shell name");
        fireEvent.change(nameInput, { target: { value: "bad name!" } });
        fireEvent.click(screen.getByRole("button", { name: "New persistent shell" }));
        expect(screen.getByRole("alert")).toHaveTextContent(
            /Session name must start with a letter or digit/u,
        );
        expect(harness.openCalls).toHaveLength(0);

        fireEvent.change(nameInput, { target: { value: "ops-shell" } });
        fireEvent.click(screen.getByRole("button", { name: "New persistent shell" }));
        await waitFor(() => expect(harness.openCalls).toHaveLength(1));
        expect(harness.openCalls[0]).toMatchObject({
            name: "ops-shell",
            persistent: true,
            workspace: "/home/dev",
        });
        await waitFor(() => expect(screen.getByText("CONTROL")).toBeInTheDocument());

        // Switch to Shell tab.
        await act(async () => {
            rerender(
                withWebDomains(
                    harness.domains,
                    <TerminalPage
                        navigate={navigate}
                        route={{
                            instance: "alpha",
                            page: "terminal",
                            tab: "instances",
                        }}
                    />,
                ),
            );
        });

        await waitFor(() => expect(screen.getByText("Shell · alpha")).toBeInTheDocument());
        await waitFor(() => expect(harness.openCalls).toHaveLength(2));
        expect(harness.openCalls[1]?.persistent).toBeUndefined();
        expect(harness.openCalls[1]?.workspace).toBe("/home/dev");
    });

    it("requires two-step confirmation before killing a running session", async () => {
        const harness = setupHarness([
            makeSession({
                command: "cargo test",
                name: "build-job",
                terminalId: "term-build-1",
            }),
        ]);
        render(
            withWebDomains(
                harness.domains,
                <TerminalPage
                    navigate={() => {}}
                    route={{
                        instance: "alpha",
                        page: "terminal",
                        tab: "sessions",
                    }}
                />,
            ),
        );

        const closeButton = await screen.findByRole("button", { name: "Close" });
        fireEvent.click(closeButton);
        expect(harness.killCalls).toHaveLength(0);
        expect(screen.getByRole("button", { name: "Confirm close" })).toBeInTheDocument();

        fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
        expect(harness.killCalls).toHaveLength(0);
        expect(screen.getByRole("button", { name: "Close" })).toBeInTheDocument();

        fireEvent.click(screen.getByRole("button", { name: "Close" }));
        fireEvent.click(screen.getByRole("button", { name: "Confirm close" }));
        await waitFor(() => expect(harness.killCalls).toHaveLength(1));
        expect(harness.killCalls[0]).toMatchObject({
            terminalId: "term-build-1",
        });
    });

    it("requires confirmation before closing a shell on the Shell tab and offers Reconnect on closed/error session", async () => {
        const harness = setupHarness([
            makeSession({
                command: "bash",
                name: "dev-shell",
                terminalId: "term-dev-1",
            }),
        ]);
        const { rerender } = render(
            withWebDomains(
                harness.domains,
                <TerminalPage
                    navigate={() => {}}
                    route={{
                        instance: "alpha",
                        page: "terminal",
                        tab: "instances",
                    }}
                />,
            ),
        );

        const closeShellBtn = await screen.findByRole("button", { name: "Close shell" });
        fireEvent.click(closeShellBtn);
        expect(harness.killCalls).toHaveLength(0);
        fireEvent.click(screen.getByRole("button", { name: "Confirm close" }));
        await waitFor(() => expect(harness.killCalls).toHaveLength(1));

        // Sessions tab shows Reconnect when session stream closes cleanly.
        rerender(
            withWebDomains(
                harness.domains,
                <TerminalPage
                    navigate={() => {}}
                    route={{
                        instance: "alpha",
                        page: "terminal",
                        tab: "sessions",
                        terminalId: "term-dev-1",
                    }}
                />,
            ),
        );
        await waitFor(() => expect(screen.getByText("connected")).toBeInTheDocument());
        const attachedStream = harness.activeStreams.at(-1)!;
        act(() => attachedStream.push({ kind: "closed" }));
        const reconnectBtn = await screen.findByRole("button", { name: "Reconnect" });
        const beforeCount = harness.activeStreams.length;
        fireEvent.click(reconnectBtn);
        await waitFor(() => expect(harness.activeStreams.length).toBeGreaterThan(beforeCount));
    });

    it("resolves xterm theme colors for Light, Dark Slate, and AMOLED palettes", () => {
        expect(resolveXtermTheme({ mode: "light", palette: "slate" })).toMatchObject({
            background: "#ffffff",
            foreground: "#191c22",
        });
        expect(resolveXtermTheme({ mode: "dark", palette: "slate" })).toMatchObject({
            background: "#0e1117",
            foreground: "#e3e7f0",
        });
        expect(resolveXtermTheme({ mode: "dark", palette: "amoled" })).toMatchObject({
            background: "#000000",
            foreground: "#e3e7f0",
        });
    });
});

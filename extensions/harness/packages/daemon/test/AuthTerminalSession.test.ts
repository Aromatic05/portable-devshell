import assert from "node:assert/strict";
import test from "node:test";

import type {
    TerminalAttachment,
    TerminalOpenAttachInput,
    TerminalStreamMessage,
    TerminalStreamSendOptions,
    TerminalTransport,
} from "@portable-devshell/shared";

import {
    AuthTerminalSession,
    buildWorkerAuthCommand,
} from "../src/domains/provider/auth/AuthTerminalSession.js";

test("buildWorkerAuthCommand quotes argv and injects TERM/COLORTERM/env", () => {
    const cmd = buildWorkerAuthCommand(["opencode", "auth", "login", "foo bar"], {
        HOME: "/tmp/p'1",
        "BAD-KEY": "skip",
    });
    assert.ok(cmd.startsWith("exec env "));
    assert.ok(cmd.includes("TERM=xterm-256color"));
    assert.ok(cmd.includes("COLORTERM=truecolor"));
    assert.ok(cmd.includes("'HOME=/tmp/p'\"'\"'1'"));
    assert.ok(!cmd.includes("BAD-KEY"));
    assert.ok(cmd.endsWith("opencode auth login 'foo bar'"));
});

test("AuthTerminalSession.openWithWorker uses openAttach, noReply input/resize, replay, and kill", async () => {
    const queue: TerminalStreamMessage[] = [];
    const waiters: Array<(msg: TerminalStreamMessage) => void> = [];
    const push = (msg: TerminalStreamMessage) => {
        const w = waiters.shift();
        if (w) w(msg);
        else queue.push(msg);
    };

    const inputs: Array<{ data: string; options?: TerminalStreamSendOptions }> = [];
    const resizes: Array<{ cols: number; rows: number; options?: TerminalStreamSendOptions }> = [];
    const acks: number[] = [];
    let openedInput: TerminalOpenAttachInput | undefined;
    let closedAttachment = false;
    let killedRemote = false;

    const attachment: TerminalAttachment = {
        ack: async (_id, throughSeq) => {
            acks.push(throughSeq);
        },
        close: () => {
            closedAttachment = true;
            push({ kind: "closed" });
        },
        next: async () => {
            const next = queue.shift();
            if (next) return next;
            return await new Promise<TerminalStreamMessage>((resolve) => waiters.push(resolve));
        },
        sendInput: async (data, _cmd, options) => {
            inputs.push({ data, options });
        },
        sendResize: async (cols, rows, _cmd, options) => {
            resizes.push({ cols, rows, options });
        },
    };

    const descriptor = {
        cols: 120,
        createdAt: new Date().toISOString(),
        generation: 2,
        instance: "local",
        latestSeq: 1,
        rows: 36,
        state: "running" as const,
        terminalId: "term-auth-1",
        version: 1,
    };

    const transport: TerminalTransport = {
        attach: async () => {
            throw new Error("should prefer openAttach");
        },
        get: async () => descriptor,
        kill: async () => {
            killedRemote = true;
            return { ...descriptor, state: "killed" };
        },
        list: async () => [descriptor],
        open: async () => {
            throw new Error("should prefer openAttach");
        },
        openAttach: async (input) => {
            openedInput = input;
            return attachment;
        },
    };

    push({ kind: "seed", session: descriptor, snapshot: { data: "init>", seq: 1 } });

    let exitCode: number | null | undefined;
    const session = await AuthTerminalSession.openWithWorker(
        transport,
        ["pi"],
        { PI_HOME: "/tmp/pi" },
        "/tmp/pi",
        (code) => {
            exitCode = code;
        },
    );

    assert.equal(openedInput?.persistent, false);
    assert.equal(openedInput?.workspace, "/tmp/pi");
    assert.ok(openedInput?.command?.includes("PI_HOME=/tmp/pi"));

    const chunks: string[] = [];
    let listenerExit: number | null | undefined;
    session.attach({
        onData: (buf) => chunks.push(buf.toString("utf8")),
        onExit: (code) => {
            listenerExit = code;
        },
    });
    assert.equal(chunks.join(""), "init>");

    session.write("hello\r");
    session.resize(100, 40);
    push({ frame: { data: "ok\r\n", seq: 2 }, kind: "output" });
    push({ event: { exitCode: 0 }, kind: "exit" });

    await new Promise((resolve) => setTimeout(resolve, 20));

    assert.deepEqual(inputs, [{ data: "hello\r", options: { noReply: true } }]);
    assert.deepEqual(resizes, [{ cols: 100, rows: 40, options: { noReply: true } }]);
    assert.deepEqual(acks, [2]);
    assert.equal(chunks.join(""), "init>ok\r\n");
    assert.equal(exitCode, 0);
    assert.equal(listenerExit, 0);

    session.kill();
    assert.equal(closedAttachment, true);
    assert.equal(killedRemote, true);
});

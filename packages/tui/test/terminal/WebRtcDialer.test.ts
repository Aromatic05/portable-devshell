import assert from "node:assert/strict";
import { access } from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";

import {
    Endpoint,
    Stream,
    type TerminalSessionDescriptor,
} from "@portable-devshell/shared";

import { ControlWebRtcBridge } from "../../../control/src/server/web/WebRtc.ts";
import {
    TuiDirectTerminalClient,
    type TuiDirectLinkMode,
} from "../../src/terminal/control/Direct.ts";
import { createTuiWebRtcDialer } from "../../src/terminal/control/WebRtcDialer.ts";

const WORKTREE_ROOT = resolve(import.meta.dirname, "../../../..");
const BINARY_NAME = process.platform === "win32" ? "devshell-worker.exe" : "devshell-worker";

async function resolveTestWorkerBinary(): Promise<string | undefined> {
    const candidates = [
        ...(process.env.CARGO_TARGET_DIR === undefined
            ? []
            : [join(process.env.CARGO_TARGET_DIR, "debug", BINARY_NAME)]),
        join(WORKTREE_ROOT, "target", "debug", BINARY_NAME),
        join(WORKTREE_ROOT, "..", "..", "target", "debug", BINARY_NAME),
    ];
    for (const candidate of candidates) {
        try {
            await access(candidate);
            return candidate;
        } catch {
            // Try next candidate.
        }
    }
    return undefined;
}

const sampleSession: TerminalSessionDescriptor = {
    cols: 80,
    createdAt: "2026-12-04T00:00:00.000Z",
    generation: 1,
    instance: "worker-local",
    latestSeq: 1,
    rows: 24,
    state: "running",
    terminalId: "term-rtc-1",
    version: 1,
};

test("Real devshell-worker _webrtc-bridge delivers TUI terminal attach/output/input end-to-end over local UDP DTLS", { timeout: 20_000 }, async (t) => {
    const workerBin = await resolveTestWorkerBinary();
    if (workerBin === undefined) {
        t.skip("devshell-worker binary not built");
        return;
    }

    // Worker-side WebRTC acceptor running an Endpoint hosting the "terminal" port.
    const workerBridge = new ControlWebRtcBridge({ workerExecutable: workerBin });
    const workerInputs: string[] = [];
    const workerEndpoints: Endpoint[] = [];
    let activeAttachment: { close(): void } | undefined;

    t.after(async () => {
        activeAttachment?.close();
        for (const ep of workerEndpoints) ep.close();
        await workerBridge.close();
    });

    const dialDirect = createTuiWebRtcDialer({
        instance: "worker-local",
        signalOffer: async ({ sdp }) => {
            const accepted = await workerBridge.acceptOffer({
                onOpen: (channel) => {
                    const ep = new Endpoint({ host: "worker-local" });
                    workerEndpoints.push(ep);
                    const stream = new Stream(ep.bind("terminal"));
                    stream.onOpen(async (incoming, name) => {
                        if (name !== "attach") return;
                        incoming.onData((msg) => {
                            const record = msg as {
                                name?: string;
                                payload?: { clientSeq?: number; data?: string };
                            };
                            if (
                                record.name === "input" &&
                                typeof record.payload?.data === "string"
                            ) {
                                workerInputs.push(record.payload.data);
                                void incoming.send({
                                    name: "inputAccepted",
                                    payload: {
                                        clientSeq: record.payload.clientSeq ?? 1,
                                        generation: 1,
                                        terminalId: "term-rtc-1",
                                        version: 1,
                                    },
                                });
                            }
                        });
                        await incoming.send({
                            name: "seed",
                            payload: {
                                session: sampleSession,
                                snapshot: { data: "prompt$ ", seq: 1 },
                            },
                        });
                        await incoming.send({
                            name: "output",
                            payload: { data: "webrtc-direct-ok\r\n", seq: 2 },
                        });
                    });
                    ep.accept(channel);
                },
                sdp,
            });
            return { sdp: accepted.sdp };
        },
        workerExecutable: workerBin,
    });

    const modes: TuiDirectLinkMode[] = [];
    let relayClosed = false;
    let resolveRelayNext: ((msg: { kind: "closed" }) => void) | undefined;
    const client = new TuiDirectTerminalClient({
        connectTimeoutMs: 10_000,
        dialDirect,
        onLinkModeChange: (mode) => modes.push(mode),
        relay: {
            attach: async () => ({
                ack: async () => {},
                close: () => {
                    relayClosed = true;
                    resolveRelayNext?.({ kind: "closed" });
                },
                next: () =>
                    relayClosed
                        ? Promise.resolve({ kind: "closed" as const })
                        : new Promise((resolveFn) => {
                              resolveRelayNext = resolveFn;
                          }),
                sendInput: async () => {},
                sendResize: async () => {},
            }),
            kill: async () => sampleSession,
            open: async () => sampleSession,
        },
    });

    const attachment = await client.attach({
        fromSeq: 1,
        generation: 1,
        takeover: true,
        terminalId: "term-rtc-1",
    });
    activeAttachment = attachment;

    const first = await attachment.next();
    assert.equal(first.kind, "seed");
    const second = await attachment.next();
    assert.equal(second.kind, "output");
    assert.equal(second.frame.data, "webrtc-direct-ok\r\n");
    assert.equal(relayClosed, true, "relay attachment must close after real WebRTC direct promotion");
    assert.deepEqual(modes, ["relay", "direct"]);

    await attachment.sendInput("whoami\n", {
        clientSeq: 1,
        generation: 1,
        terminalId: "term-rtc-1",
        version: 1,
    });
    const ack = await attachment.next();
    assert.equal(ack.kind, "inputAccepted");
    assert.deepEqual(workerInputs, ["whoami\n"]);

    attachment.close();
});

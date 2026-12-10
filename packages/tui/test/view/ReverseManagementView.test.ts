import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import test from "node:test";
import { stripVTControlCharacters } from "node:util";
import React from "react";
import { render } from "ink";
import type {
    ReverseInviteCreateResult,
    ReverseInviteRecord,
    ReverseMigrationDirective,
} from "@portable-devshell/shared";

import { TuiRuntime } from "../../src/app/Runtime.ts";
import { TuiTerminalSession } from "../../src/terminal/emulation/Session.ts";
import { TuiOverlayReverseInvites } from "../../src/view/overlay/ReverseInvites.tsx";
import { TuiOverlayReverseMigration } from "../../src/view/overlay/ReverseMigration.tsx";
import { TuiDomainHarness } from "../support/DomainHarness.ts";

function stripAnsi(text: string): string {
    return stripVTControlCharacters(text);
}

async function renderToString(element: React.ReactElement): Promise<string> {
    const stdout = Object.assign(new PassThrough(), {
        columns: 120,
        isTTY: true,
        rows: 30,
    });
    const chunks: string[] = [];
    stdout.on("data", (chunk: Buffer | string) => {
        chunks.push(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
    });
    const instance = render(element, {
        debug: true,
        exitOnCtrlC: false,
        stdout: stdout as never,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    instance.unmount();
    stdout.destroy();
    return stripAnsi(chunks.join(""));
}

test("ReverseInvites Ink overlay renders all invite statuses, metadata, and create form", async () => {
    const invites: ReverseInviteRecord[] = [
        {
            codePrefix: "inv_a1",
            createdAt: "2026-12-01T00:00:00.000Z",
            enrolledInstances: ["mac-mini", "gpu-1"],
            expiresAt: "2099-12-31T00:00:00.000Z",
            inviteId: "inv-active-1",
            label: "team-laptops",
            maxUses: 5,
            revoked: false,
            usedCount: 2,
        },
        {
            codePrefix: "inv_b2",
            createdAt: "2026-12-01T00:00:00.000Z",
            enrolledInstances: [],
            expiresAt: "2099-12-31T00:00:00.000Z",
            inviteId: "inv-revoked-2",
            maxUses: 1,
            revoked: true,
            usedCount: 0,
        },
        {
            codePrefix: "inv_c3",
            createdAt: "2020-01-01T00:00:00.000Z",
            enrolledInstances: [],
            expiresAt: "2020-01-02T00:00:00.000Z",
            inviteId: "inv-expired-3",
            label: "old-invite",
            maxUses: 3,
            revoked: false,
            usedCount: 1,
        },
        {
            codePrefix: "inv_d4",
            createdAt: "2026-12-01T00:00:00.000Z",
            enrolledInstances: ["ci-1"],
            expiresAt: "2099-12-31T00:00:00.000Z",
            inviteId: "inv-used-4",
            label: "one-shot",
            maxUses: 1,
            revoked: false,
            usedCount: 1,
        },
    ];

    const listOutput = await renderToString(
        React.createElement(TuiOverlayReverseInvites, {
            overlay: {
                invites,
                kind: "reverse-invites",
                loading: false,
                selectedIndex: 0,
            },
            viewportRows: 24,
            width: 110,
        }),
    );

    assert.match(listOutput, /Reverse Invites \(4\)/);
    assert.match(listOutput, /inv-active-1/);
    assert.match(listOutput, /team-laptops/);
    assert.match(listOutput, /active/);
    assert.match(listOutput, /2\/5/);
    assert.match(listOutput, /mac-mini, gpu-1/);
    assert.match(listOutput, /inv-revoked-2 \| - \| revoked/);
    assert.match(listOutput, /inv-expired-3 \| old-invite \| expired/);
    assert.match(listOutput, /inv-used-4 \| one-shot \| exhausted/);

    const formOutput = await renderToString(
        React.createElement(TuiOverlayReverseInvites, {
            overlay: {
                form: {
                    focusedField: "ttlSeconds",
                    label: "edge-box",
                    maxUses: "4",
                    ttlSeconds: "86400",
                },
                invites,
                kind: "reverse-invites",
                loading: false,
                selectedIndex: 0,
            },
            viewportRows: 24,
            width: 110,
        }),
    );

    assert.match(formOutput, /Create Reverse Invite/);
    assert.match(formOutput, /edge-box/);
    assert.match(formOutput, /Max uses \(1-100\): 4/);
    assert.match(formOutput, /TTL seconds: 86400.*\[24h\]/);
});

test("ReverseMigration Ink overlay renders idle, active (completed/pending/failed), legacy, and start form", async () => {
    const idleOutput = await renderToString(
        React.createElement(TuiOverlayReverseMigration, {
            overlay: {
                kind: "reverse-migration",
                loading: false,
                migration: null,
                scrollOffset: 0,
            },
            viewportRows: 24,
            width: 110,
        }),
    );
    assert.match(idleOutput, /No active migration/);
    assert.match(idleOutput, /s start migration/);

    const active: ReverseMigrationDirective = {
        completedInstances: ["worker-a"],
        controllerUrl: "https://next.control.test",
        createdAt: "2026-12-10T12:00:00.000Z",
        failedInstances: {
            "worker-c": "SPKI pin mismatch",
        },
        migrationId: "mig-99",
        spkiSha256: "abc123pin",
        targetInstances: ["worker-a", "worker-b", "worker-c"],
    };
    const activeOutput = await renderToString(
        React.createElement(TuiOverlayReverseMigration, {
            overlay: {
                kind: "reverse-migration",
                loading: false,
                migration: active,
                scrollOffset: 0,
            },
            viewportRows: 24,
            width: 110,
        }),
    );
    assert.match(activeOutput, /Migration ID: mig-99/);
    assert.match(activeOutput, /Controller URL: https:\/\/next\.control\.test/);
    assert.match(activeOutput, /SPKI SHA-256: abc123pin/);
    assert.match(activeOutput, /Completed \(1\/3\): worker-a/);
    assert.match(activeOutput, /Pending \(1\): worker-b/);
    assert.match(activeOutput, /Failed \(1\):/);
    assert.match(activeOutput, /worker-c: SPKI pin mismatch/);
    assert.match(activeOutput, /x cancel migration/);

    const legacyOutput = await renderToString(
        React.createElement(TuiOverlayReverseMigration, {
            overlay: {
                kind: "reverse-migration",
                loading: false,
                migration: {
                    completedInstances: [],
                    controllerUrl: "https://legacy.control.test",
                    createdAt: "2026-12-10T12:00:00.000Z",
                    failedInstances: {},
                    migrationId: "mig-legacy",
                },
                scrollOffset: 0,
            },
            viewportRows: 24,
            width: 110,
        }),
    );
    assert.match(legacyOutput, /Unknown \(legacy directive\)/);

    const formOutput = await renderToString(
        React.createElement(TuiOverlayReverseMigration, {
            overlay: {
                form: {
                    controllerUrl: "https://new.example",
                    focusedField: "controllerUrl",
                    spkiSha256: "",
                },
                kind: "reverse-migration",
                loading: false,
                migration: null,
                scrollOffset: 0,
            },
            viewportRows: 24,
            width: 110,
        }),
    );
    assert.match(formOutput, /Start Control Address Migration/);
    assert.match(formOutput, /https:\/\/new\.example/);
    assert.match(formOutput, /Keep the old Control address reachable/);
});

test("Real TuiRuntime wires Reverse Invites and Reverse Address Migration end-to-end", async () => {
    class Input extends PassThrough {
        isTTY = true;
        setRawMode() {
            return this;
        }
        ref() {
            return this;
        }
        unref() {
            return this;
        }
    }
    const stdin = new Input();
    const stdout = Object.assign(new PassThrough(), {
        columns: 120,
        isTTY: true,
        rows: 32,
    });
    stdout.resume();

    let invites: ReverseInviteRecord[] = [];
    let migration: ReverseMigrationDirective | null = null;
    const harness = new TuiDomainHarness({
        instanceList: [
            {
                enabled: true,
                homeDirectory: "/home/dev",
                mcpEnabled: true,
                name: "alpha",
            },
        ],
        reverse: {
            cancelMigration: async () => {
                migration = null;
                return { cancelled: true };
            },
            createInvite: async (input) => {
                const record: ReverseInviteRecord = {
                    codePrefix: "inv_e2e",
                    createdAt: "2026-12-10T00:00:00.000Z",
                    enrolledInstances: [],
                    expiresAt: "2099-12-10T00:00:00.000Z",
                    inviteId: "inv-e2e-1",
                    ...(input?.label === undefined
                        ? {}
                        : { label: input.label }),
                    maxUses: input?.maxUses ?? 1,
                    revoked: false,
                    usedCount: 0,
                };
                invites = [record];
                const result: ReverseInviteCreateResult = {
                    commands: {
                        linux: "devshell-worker enroll --invite inv_e2e_code",
                        macos: "devshell-worker enroll --invite inv_e2e_code",
                        windows: "devshell-worker.exe enroll --invite inv_e2e_code",
                    },
                    controllerUrl: "https://e2e.control.test",
                    invite: record,
                    inviteCode: "inv_e2e_code",
                };
                return result;
            },
            getMigrationStatus: async () => ({ migration }),
            listInvites: async () => ({ invites }),
            revokeInvite: async (inviteId) => {
                invites = invites.map((item) =>
                    item.inviteId === inviteId
                        ? { ...item, revoked: true }
                        : item,
                );
                return { inviteId, revoked: true };
            },
            startMigration: async (input) => {
                migration = {
                    completedInstances: [],
                    controllerUrl: input.controllerUrl,
                    createdAt: "2026-12-10T00:00:00.000Z",
                    failedInstances: {},
                    migrationId: "mig-e2e-1",
                    ...(input.spkiSha256 === undefined
                        ? {}
                        : { spkiSha256: input.spkiSha256 }),
                    targetInstances: ["alpha"],
                };
                return migration;
            },
        },
    });
    const terminal = new TuiTerminalSession({
        ptyFactory: () => ({
            kill() {},
            onData() {
                return { dispose() {} };
            },
            onExit() {
                return { dispose() {} };
            },
            resize() {},
            write() {},
        }),
    });

    const runtime = new TuiRuntime(
        { stdin: stdin as never, stdout: stdout as never },
        { domains: harness.value, inkDebug: true, terminal },
    );
    const running = runtime.run();
    const waitFor = async (predicate: () => boolean) => {
        const deadline = Date.now() + 3000;
        while (!predicate()) {
            assert.ok(Date.now() < deadline, "Timed out waiting for TUI state");
            await new Promise((resolve) => setTimeout(resolve, 10));
        }
    };

    try {
        await waitFor(
            () => runtime.store.getState().connection.status === "connected",
        );
        // Navigate to Instances page (key "1")
        await runtime.handleInput("1", {});
        assert.equal(runtime.store.getState().ui.selectedPage, "instances");

        // Open Reverse Invites with 'i' and create an invite
        await runtime.handleInput("i", {});
        assert.equal(
            runtime.store.getState().interaction.focusScope,
            "reverseInvites",
        );
        await runtime.handleInput("c", {});
        await runtime.handleInput("my-node", {});
        await runtime.handleInput("", { return: true });
        assert.equal(
            runtime.store.getState().interaction.focusScope,
            "textDetail",
        );
        const createdDetail =
            runtime.store.getState().interaction.overlays.at(-1);
        assert.ok(createdDetail?.kind === "text-detail");
        assert.match(createdDetail.body, /inv_e2e_code/);
        assert.match(createdDetail.body, /devshell-worker\.exe enroll/);

        // Esc twice back to Instances
        await runtime.handleInput("", { escape: true });
        await runtime.handleInput("", { escape: true });
        assert.equal(runtime.store.getState().interaction.overlays.length, 0);

        // Open Reverse Migration with 'g', start migration, confirm, cancel, confirm
        await runtime.handleInput("g", {});
        assert.equal(
            runtime.store.getState().interaction.focusScope,
            "reverseMigration",
        );
        await runtime.handleInput("s", {});
        await runtime.handleInput("https://next.e2e.test", {});
        await runtime.handleInput("", { return: true });
        assert.equal(runtime.store.getState().interaction.focusScope, "confirm");
        await runtime.handleInput("", { rightArrow: true });
        await runtime.handleInput("", { return: true });
        assert.equal(
            runtime.store.getState().interaction.focusScope,
            "reverseMigration",
        );
        const activeOverlay =
            runtime.store.getState().interaction.overlays.at(-1);
        assert.ok(activeOverlay?.kind === "reverse-migration");
        assert.equal(
            activeOverlay.migration?.controllerUrl,
            "https://next.e2e.test",
        );

        await runtime.handleInput("x", {});
        await runtime.handleInput("", { rightArrow: true });
        await runtime.handleInput("", { return: true });
        const clearedOverlay =
            runtime.store.getState().interaction.overlays.at(-1);
        assert.ok(clearedOverlay?.kind === "reverse-migration");
        assert.equal(clearedOverlay.migration, null);
    } finally {
        await runtime.stop();
        await running;
        stdin.destroy();
        stdout.destroy();
    }
});

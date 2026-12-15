import assert from "node:assert/strict";
import test from "node:test";

import {
    CONTROL_PROTOCOL_VERSION,
    type ConnectionTransport,
    type ReverseInviteCreateInput,
    type ReverseInviteCreateResult,
    type ReverseInviteRecord,
    type ReverseMigrationDirective,
} from "@portable-devshell/shared";

import { CliMain } from "../../src/app/Main.js";
import { renderInstanceUsage } from "../../src/command/Usage.js";
import { executeInstanceLifecycle } from "../../src/command/instance/lifecycle/Command.js";
import {
    renderReverseInviteCreate,
    renderReverseInviteList,
    renderReverseInviteRevoke,
    renderReverseMigrationCancel,
    renderReverseMigrationStart,
    renderReverseMigrationStatus,
} from "../../src/command/instance/lifecycle/Reverse.js";
import type { CliClients } from "../../src/transport/Client.js";

test("renderReverseInviteList formats empty state and all invite statuses", () => {
    assert.equal(renderReverseInviteList([]), "No reverse invites.\n");

    const nowMs = Date.parse("2026-06-01T12:00:00.000Z");
    const invites: ReverseInviteRecord[] = [
        {
            codePrefix: "inv_active01",
            createdAt: "2026-06-01T10:00:00.000Z",
            enrolledInstances: ["mac-1"],
            expiresAt: "2026-06-02T12:00:00.000Z",
            inviteId: "id-active",
            label: "Dev Laptops",
            maxUses: 5,
            revoked: false,
            usedCount: 1,
        },
        {
            codePrefix: "inv_exhaust1",
            createdAt: "2026-06-01T09:00:00.000Z",
            enrolledInstances: ["linux-1", "linux-2"],
            expiresAt: "2026-06-02T12:00:00.000Z",
            inviteId: "id-exhausted",
            maxUses: 2,
            revoked: false,
            usedCount: 2,
        },
        {
            codePrefix: "inv_expired1",
            createdAt: "2026-05-30T09:00:00.000Z",
            enrolledInstances: [],
            expiresAt: "2026-06-01T11:59:59.000Z",
            inviteId: "id-expired",
            maxUses: 3,
            revoked: false,
            usedCount: 0,
        },
        {
            codePrefix: "inv_revoked1",
            createdAt: "2026-05-29T09:00:00.000Z",
            enrolledInstances: [],
            expiresAt: "2026-05-30T09:00:00.000Z",
            inviteId: "id-revoked",
            label: "Old Key",
            maxUses: 1,
            revoked: true,
            revokedAt: "2026-05-29T10:00:00.000Z",
            usedCount: 1,
        },
    ];

    const rendered = renderReverseInviteList(invites, nowMs);
    const lines = rendered.trimEnd().split("\n");
    assert.equal(lines.length, 4);
    assert.equal(
        lines[0],
        "id-active\tactive\tprefix=inv_active01\tuses=1/5\texpires=2026-06-02T12:00:00.000Z\tlabel=Dev Laptops\tenrolled=mac-1",
    );
    assert.equal(
        lines[1],
        "id-exhausted\texhausted\tprefix=inv_exhaust1\tuses=2/2\texpires=2026-06-02T12:00:00.000Z\tenrolled=linux-1,linux-2",
    );
    assert.equal(
        lines[2],
        "id-expired\texpired\tprefix=inv_expired1\tuses=0/3\texpires=2026-06-01T11:59:59.000Z",
    );
    assert.equal(
        lines[3],
        "id-revoked\trevoked\tprefix=inv_revoked1\tuses=1/1\texpires=2026-05-30T09:00:00.000Z\tlabel=Old Key",
    );
});

test("renderReverseInviteCreate formats required and optional fields and OS commands", () => {
    const baseResult: ReverseInviteCreateResult = {
        commands: {
            linux: "curl -fsSL https://ctl.example/enroll.sh | sh -s -- --invite inv_secret",
            macos: "curl -fsSL https://ctl.example/enroll.sh | sh -s -- --invite inv_secret",
            windows: "irm https://ctl.example/enroll.ps1 | iex",
        },
        controllerUrl: "https://ctl.example",
        invite: {
            codePrefix: "inv_secret12",
            createdAt: "2026-06-01T10:00:00.000Z",
            enrolledInstances: [],
            expiresAt: "2026-06-02T10:00:00.000Z",
            inviteId: "inv-id-1",
            label: "Build Fleet",
            maxUses: 10,
            revoked: false,
            usedCount: 0,
        },
        inviteCode: "inv_secret_full_code",
        shareUrl: "https://ctl.example/enroll/inv_secret_full_code",
    };

    const fullText = renderReverseInviteCreate(baseResult);
    assert.match(fullText, /^inviteId: inv-id-1$/mu);
    assert.match(fullText, /^inviteCode: inv_secret_full_code$/mu);
    assert.match(fullText, /^controllerUrl: https:\/\/ctl\.example$/mu);
    assert.match(fullText, /^expiresAt: 2026-06-02T10:00:00\.000Z$/mu);
    assert.match(fullText, /^maxUses: 10$/mu);
    assert.match(fullText, /^label: Build Fleet$/mu);
    assert.match(
        fullText,
        /^shareUrl: https:\/\/ctl\.example\/enroll\/inv_secret_full_code$/mu,
    );
    assert.match(fullText, /^\s+linux: curl -fsSL/mu);
    assert.match(fullText, /^\s+macos: curl -fsSL/mu);
    assert.match(fullText, /^\s+windows: irm https:\/\//mu);

    const minimalResult: ReverseInviteCreateResult = {
        ...baseResult,
        invite: {
            ...baseResult.invite,
            label: undefined,
        },
        shareUrl: undefined,
    };
    const minimalText = renderReverseInviteCreate(minimalResult);
    assert.doesNotMatch(minimalText, /^label:/mu);
    assert.doesNotMatch(minimalText, /^shareUrl:/mu);
});

test("renderReverseInviteRevoke formats inviteId and revoked flag", () => {
    assert.equal(
        renderReverseInviteRevoke({ inviteId: "inv-id-9", revoked: true }),
        "inviteId: inv-id-9\nrevoked: true\n",
    );
});

test("renderReverseMigrationStatus and Start and Cancel cover null, active, pending, failed, and cancel states", () => {
    assert.equal(
        renderReverseMigrationStatus(null),
        "No active reverse migration.\n",
    );

    const directive: ReverseMigrationDirective = {
        completedInstances: ["host-a"],
        controllerUrl: "https://new.ctl.example",
        createdAt: "2026-06-01T12:00:00.000Z",
        failedInstances: {
            "host-d": "TLS handshake failed",
            "host-b": "connection refused",
        },
        migrationId: "mig-123",
        spkiSha256: "sha256-pin-value",
        targetInstances: ["host-a", "host-b", "host-c", "host-d", "host-e"],
    };

    const statusText = renderReverseMigrationStatus(directive);
    assert.equal(
        statusText,
        [
            "migrationId: mig-123",
            "controllerUrl: https://new.ctl.example",
            "spkiSha256: sha256-pin-value",
            "createdAt: 2026-06-01T12:00:00.000Z",
            "completedInstances: host-a",
            "pendingInstances: host-c, host-e",
            "failedInstances:",
            "  host-b: connection refused",
            "  host-d: TLS handshake failed",
            "",
        ].join("\n"),
    );

    const legacyDirective: ReverseMigrationDirective = {
        completedInstances: [],
        controllerUrl: "https://new.ctl.example",
        createdAt: "2026-06-01T12:00:00.000Z",
        failedInstances: {},
        migrationId: "mig-legacy",
    };
    const legacyText = renderReverseMigrationStatus(legacyDirective);
    assert.doesNotMatch(legacyText, /^spkiSha256:/mu);
    assert.match(legacyText, /^completedInstances: -$/mu);
    assert.match(legacyText, /^pendingInstances: -$/mu);
    assert.match(legacyText, /^failedInstances: -$/mu);

    const startedText = renderReverseMigrationStart(directive);
    assert.match(startedText, /^Reverse migration started\.$/mu);
    assert.match(startedText, /^migrationId: mig-123$/mu);
    assert.match(
        startedText,
        /Keep the old controller address available until all devices confirm migration\./u,
    );

    assert.equal(
        renderReverseMigrationCancel({ cancelled: false }),
        "No active reverse migration to cancel.\n",
    );
    assert.equal(
        renderReverseMigrationCancel({ cancelled: true }),
        "Reverse migration cancelled.\n",
    );
    assert.equal(
        renderReverseMigrationCancel({
            cancelled: true,
            migrationId: "mig-123",
        }),
        "Reverse migration cancelled.\nmigrationId: mig-123\n",
    );
});

test("CliMain executes all reverse invite and migration commands in text and json output modes", async () => {
    const inviteRecord: ReverseInviteRecord = {
        codePrefix: "inv_prefix01",
        createdAt: "2026-06-01T10:00:00.000Z",
        enrolledInstances: ["worker-1"],
        expiresAt: "2099-01-01T00:00:00.000Z",
        inviteId: "inv-1",
        label: "Team",
        maxUses: 5,
        revoked: false,
        usedCount: 1,
    };
    const createResult: ReverseInviteCreateResult = {
        commands: {
            linux: "devshell-worker enroll --linux",
            macos: "devshell-worker enroll --macos",
            windows: "devshell-worker enroll --windows",
        },
        controllerUrl: "https://ctl.example",
        invite: inviteRecord,
        inviteCode: "inv_full_code_1",
    };
    const migrationDirective: ReverseMigrationDirective = {
        completedInstances: ["worker-1"],
        controllerUrl: "https://next.ctl.example",
        createdAt: "2026-06-01T12:00:00.000Z",
        failedInstances: { "worker-3": "timeout" },
        migrationId: "mig-99",
        spkiSha256: "pin-abc",
        targetInstances: ["worker-1", "worker-2", "worker-3"],
    };

    const recordedCalls: Array<{ method: string; arg?: unknown }> = [];
    let currentMigration: ReverseMigrationDirective | null = null;

    const reverseTransport: ConnectionTransport = {
        async cancelMigration(migrationId) {
            recordedCalls.push({ arg: migrationId, method: "cancelMigration" });
            if (currentMigration !== null && currentMigration.migrationId !== migrationId)
                throw new Error("The active reverse migration changed.");
            const cancelled = currentMigration !== null;
            currentMigration = null;
            return { cancelled };
        },
        async createCode() {
            throw new Error("not used");
        },
        async createInvite(input?: ReverseInviteCreateInput) {
            recordedCalls.push({ arg: input, method: "createInvite" });
            return createResult;
        },
        async getMigrationStatus() {
            recordedCalls.push({ method: "getMigrationStatus" });
            return { migration: currentMigration };
        },
        async listInvites() {
            recordedCalls.push({ method: "listInvites" });
            return { invites: [inviteRecord] };
        },
        async revokeInvite(inviteId: string) {
            recordedCalls.push({ arg: inviteId, method: "revokeInvite" });
            return { inviteId, revoked: true };
        },
        async revokeToken() {
            throw new Error("not used");
        },
        async rotateToken() {
            throw new Error("not used");
        },
        async startMigration(input) {
            recordedCalls.push({ arg: input, method: "startMigration" });
            currentMigration = migrationDirective;
            return migrationDirective;
        },
    };

    const fakeClients = {
        cli: { commands: async () => [] },
        close() {},
        reverse: reverseTransport,
        server: {
            hello: async () => ({
                capabilities: ["request"],
                protocolVersion: CONTROL_PROTOCOL_VERSION,
            }),
        },
    } as unknown as CliClients;

    const stdout = createBuffer();
    const stderr = createBuffer();
    const runCli = async (args: string[]) =>
        await new CliMain({
            createCliClients: () => fakeClients,
            stderr,
            stdout,
        }).run(args);

    // 1. invite list (text & json)
    assert.equal(await runCli(["instance", "invite", "list"]), 0);
    assert.match(stdout.flush(), /inv-1\tactive\tprefix=inv_prefix01\tuses=1\/5/u);
    assert.equal(
        await runCli(["--output", "json", "instance", "invite", "list"]),
        0,
    );
    assert.deepEqual(JSON.parse(stdout.flush()), { invites: [inviteRecord] });

    // 2. invite create (text & json)
    assert.equal(
        await runCli([
            "instance",
            "invite",
            "create",
            "--label",
            "Team",
            "--max-uses",
            "5",
            "--expires-in",
            "3600",
        ]),
        0,
    );
    const createText = stdout.flush();
    assert.match(createText, /inviteCode: inv_full_code_1/u);
    assert.match(createText, /windows: devshell-worker enroll --windows/u);
    assert.equal(
        await runCli([
            "--output",
            "json",
            "instance",
            "invite",
            "create",
            "--ttl",
            "1800",
        ]),
        0,
    );
    assert.deepEqual(JSON.parse(stdout.flush()), createResult);

    // 3. invite revoke (text & json)
    assert.equal(await runCli(["instance", "invite", "revoke", "inv-1"]), 0);
    assert.equal(stdout.flush(), "inviteId: inv-1\nrevoked: true\n");
    assert.equal(
        await runCli([
            "--output",
            "json",
            "instance",
            "invite",
            "revoke",
            "inv-1",
        ]),
        0,
    );
    assert.deepEqual(JSON.parse(stdout.flush()), {
        inviteId: "inv-1",
        revoked: true,
    });

    // 4. migration status when inactive (text & json)
    assert.equal(await runCli(["instance", "migration", "status"]), 0);
    assert.equal(stdout.flush(), "No active reverse migration.\n");
    assert.equal(
        await runCli(["--output", "json", "instance", "migration", "status"]),
        0,
    );
    assert.deepEqual(JSON.parse(stdout.flush()), { migration: null });

    // 5. migration cancel when inactive
    assert.equal(await runCli(["instance", "migration", "cancel"]), 0);
    assert.equal(stdout.flush(), "No active reverse migration to cancel.\n");

    // 6. migration start (text & json)
    assert.equal(
        await runCli([
            "instance",
            "migration",
            "start",
            "https://next.ctl.example",
            "--spki-sha256",
            "pin-abc",
        ]),
        0,
    );
    const startText = stdout.flush();
    assert.match(startText, /Reverse migration started\./u);
    assert.match(startText, /pendingInstances: worker-2/u);
    assert.match(startText, /worker-3: timeout/u);
    assert.equal(
        await runCli([
            "--output",
            "json",
            "instance",
            "migration",
            "start",
            "https://next.ctl.example",
        ]),
        0,
    );
    assert.deepEqual(JSON.parse(stdout.flush()), migrationDirective);

    // 7. migration status when active (text & json)
    assert.equal(await runCli(["instance", "migration", "status"]), 0);
    const activeStatusText = stdout.flush();
    assert.match(activeStatusText, /migrationId: mig-99/u);
    assert.match(activeStatusText, /pendingInstances: worker-2/u);
    assert.equal(
        await runCli(["--output", "json", "instance", "migration", "status"]),
        0,
    );
    assert.deepEqual(JSON.parse(stdout.flush()), {
        migration: migrationDirective,
    });

    // 8. migration cancel when active (text & json)
    assert.equal(await runCli(["instance", "migration", "cancel"]), 0);
    assert.equal(stdout.flush(), "Reverse migration cancelled.\n");
    currentMigration = migrationDirective;
    assert.equal(
        await runCli(["--output", "json", "instance", "migration", "cancel"]),
        0,
    );
    assert.deepEqual(JSON.parse(stdout.flush()), { cancelled: true });

    assert.deepEqual(
        recordedCalls.filter((call) => call.method === "cancelMigration"),
        [
            { arg: "mig-99", method: "cancelMigration" },
            { arg: "mig-99", method: "cancelMigration" },
        ],
    );
    currentMigration = migrationDirective;
    assert.notEqual(await runCli(["instance", "migration", "cancel", "--migration-id", "stale"]), 0);
    assert.match(stderr.flush(), /migration changed/u);
    assert.equal(currentMigration, migrationDirective);
    assert.deepEqual(recordedCalls.at(-1), { arg: "stale", method: "cancelMigration" });

    // 9. --help output works cleanly
    assert.equal(await runCli(["instance", "invite", "--help"]), 0);
    assert.equal(stdout.flush(), `${renderInstanceUsage("invite")}\n`);
    assert.equal(await runCli(["instance", "migration", "--help"]), 0);
    assert.equal(stdout.flush(), `${renderInstanceUsage("migration")}\n`);

    assert.equal(stderr.flush(), "");

    // Verify forwarded payloads
    assert.deepEqual(recordedCalls.slice(0, 5), [
        { method: "listInvites" },
        { method: "listInvites" },
        {
            arg: { label: "Team", maxUses: 5, ttlSeconds: 3600 },
            method: "createInvite",
        },
        { arg: { ttlSeconds: 1800 }, method: "createInvite" },
        { arg: "inv-1", method: "revokeInvite" },
    ]);
    assert.deepEqual(
        recordedCalls.filter((call) => call.method === "startMigration"),
        [
            {
                arg: {
                    controllerUrl: "https://next.ctl.example",
                    spkiSha256: "pin-abc",
                },
                method: "startMigration",
            },
            {
                arg: { controllerUrl: "https://next.ctl.example" },
                method: "startMigration",
            },
        ],
    );
});

test("executeInstanceLifecycle propagates reverse invite/migration errors without emitting output", async () => {
    const written: unknown[] = [];
    const failure = new Error("reverse connection unavailable");
    await assert.rejects(
        executeInstanceLifecycle(
            { inviteId: "inv-missing", kind: "instance.invite.revoke" },
            {
                clients: {
                    reverse: {
                        async revokeInvite() {
                            throw failure;
                        },
                    },
                },
                writeValue(value: unknown) {
                    written.push(value);
                },
            } as never,
        ),
        (error) => error === failure,
    );
    await assert.rejects(
        executeInstanceLifecycle(
            {
                controllerUrl: "https://bad.example",
                kind: "instance.migration.start",
            },
            {
                clients: {
                    reverse: {
                        async startMigration() {
                            throw failure;
                        },
                    },
                },
                writeValue(value: unknown) {
                    written.push(value);
                },
            } as never,
        ),
        (error) => error === failure,
    );
    assert.deepEqual(written, []);
});

function createBuffer(): {
    flush: () => string;
    write: (chunk: string) => void;
} {
    const chunks: string[] = [];
    return {
        flush() {
            const value = chunks.join("");
            chunks.length = 0;
            return value;
        },
        write(chunk: string) {
            chunks.push(chunk);
        },
    };
}

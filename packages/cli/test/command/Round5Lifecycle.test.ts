import assert from "node:assert/strict";
import test from "node:test";

import { executeInstanceLifecycle } from "../../src/command/instance/lifecycle/Command.js";

type Command = Parameters<typeof executeInstanceLifecycle>[0];

for (const tc of [
    {
        name: "Round5 delete forwards the exact instance and returns provider result",
        command: { kind: "instance.delete", instance: "remote-one" } as Command,
        client: (calls: string[]) => ({
            instance: {
                async delete(name: string) {
                    calls.push(name);
                    return { deleted: true, cleanup: "complete" };
                },
            },
        }),
        expectedCalls: ["remote-one"],
        expectedOutput: [{ deleted: true, cleanup: "complete" }],
    },
    {
        name: "Round5 cleanup listing displays outstanding debt without attempting retry",
        command: { kind: "instance.cleanup.list" } as Command,
        client: (calls: string[]) => {
            const debts = [
                {
                    instance: "podman-old",
                    generationId: "gen-7",
                    state: "orphaned",
                    guidance: "Remove container manually",
                },
            ];
            return {
                instance: {
                    async listCleanupDebts() {
                        calls.push("list");
                        return debts;
                    },
                    async retryCleanupDebt() {
                        calls.push("retry");
                        return [];
                    },
                },
            };
        },
        expectedCalls: ["list"],
        expectedOutput: [
            [
                {
                    instance: "podman-old",
                    generationId: "gen-7",
                    state: "orphaned",
                    guidance: "Remove container manually",
                },
            ],
        ],
    },
    {
        name: "Round5 cleanup retry scopes work to the requested instance and prints result",
        command: { kind: "instance.cleanup.retry", instance: "podman-old" } as Command,
        client: (calls: string[]) => ({
            instance: {
                async retryCleanupDebt(name: string) {
                    calls.push(name);
                    return [{ instance: "podman-old", generationId: "gen-7", state: "cleaned" }];
                },
            },
        }),
        expectedCalls: ["podman-old"],
        expectedOutput: [[{ instance: "podman-old", generationId: "gen-7", state: "cleaned" }]],
    },
]) {
    test(tc.name, async () => {
        const calls: string[] = [];
        const output: unknown[] = [];
        await executeInstanceLifecycle(tc.command, {
            clients: tc.client(calls),
            writeJson(value: unknown) {
                output.push(value);
            },
        } as never);
        assert.deepEqual(calls, tc.expectedCalls);
        assert.deepEqual(output, tc.expectedOutput);
    });
}

test("Round5 reverse code command prints expiration metadata returned by Control", async () => {
    const output: Array<{ value: unknown; text: string }> = [];
    const code = {
        instance: "reverse-one",
        controllerUrl: "https://control.invalid",
        deviceCode: "one-time",
        expiresAt: "2030-01-01T00:00:00.000Z",
    };
    await executeInstanceLifecycle({ kind: "instance.deviceCode", instance: "reverse-one" }, {
        clients: {
            reverse: {
                async createCode(name: string) {
                    assert.equal(name, "reverse-one");
                    return code;
                },
            },
        },
        writeValue(value: unknown, text: string) {
            output.push({ value, text });
        },
    } as never);
    assert.deepEqual(output, [
        {
            value: code,
            text: `instance: ${code.instance}\ndevice code: ${code.deviceCode}\nexpires: ${code.expiresAt}\nenroll: devshell-worker enroll --controller ${code.controllerUrl} --instance ${code.instance} --device-code ${code.deviceCode}\nIf this code expires, rerun: devshell instance device-code ${code.instance}\n`,
        },
    ]);
});

for (const tc of [
    {
        name: "Round5 delete provider failure is propagated without false success output",
        command: { kind: "instance.delete", instance: "ssh-one" } as Command,
        failure: { code: "provider.unreachable", message: "SSH host refused connection" },
        scope: "instance" as const,
        method: "delete",
        writer: "writeJson" as const,
    },
    {
        name: "Round5 cleanup retry provider error remains a failure and emits no success",
        command: { kind: "instance.cleanup.retry", instance: "podman-old" } as Command,
        failure: new Error("container runtime unavailable"),
        scope: "instance" as const,
        method: "retryCleanupDebt",
        writer: "writeJson" as const,
    },
    {
        name: "Round5 stale reverse credentials reject without printing a replacement code",
        command: { kind: "instance.deviceCode", instance: "reverse-one" } as Command,
        failure: { code: "reverse.instanceNotFound", message: "Instance credential is stale" },
        scope: "reverse" as const,
        method: "createCode",
        writer: "writeValue" as const,
    },
    {
        name: "Round5 token rotation provider error cannot appear as successful rotation",
        command: { kind: "instance.rotateToken", instance: "reverse-one" } as Command,
        failure: new Error("credential store is locked"),
        scope: "reverse" as const,
        method: "rotateToken",
        writer: "writeValue" as const,
    },
]) {
    test(tc.name, async () => {
        const output: unknown[] = [];
        await assert.rejects(
            executeInstanceLifecycle(tc.command, {
                clients: {
                    [tc.scope]: {
                        async [tc.method]() {
                            throw tc.failure;
                        },
                    },
                },
                [tc.writer](value: unknown) {
                    output.push(value);
                },
            } as never),
            (error) => error === tc.failure,
        );
        assert.deepEqual(output, []);
    });
}

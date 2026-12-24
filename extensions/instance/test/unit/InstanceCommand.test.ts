import { projectCapabilityObjectToCli } from "@portable-devshell/extension/capability";
import assert from "node:assert/strict";
import test from "node:test";

import type { ExtensionJsonValue } from "@portable-devshell/extension";
import type {
    CliModelCommandInvocationContext,
    CliModelInstanceReference,
} from "@portable-devshell/extension/cli";
import type { ExtensionInstanceObserveCapability } from "@portable-devshell/extension/instance";

import {
    createInstanceCapabilityBinding,
    instanceCapability,
    instanceCapabilityDescriptor,
} from "../../src/builtin/InstanceCapability.ts";

function snapshot(name: string) {
    return {
        connectionState: "connected" as const,
        daemonState: "running" as const,
        lastSeq: 3,
        name,
        ready: true,
        status: "ready" as const,
    };
}

function fakeCapability(): ExtensionInstanceObserveCapability {
    return {
        async list() {
            return [
                {
                    enabled: true,
                    mcpEnabled: true,
                    name: "local-test",
                    provider: "local",
                    snapshot: snapshot("local-test"),
                },
                {
                    enabled: true,
                    mcpEnabled: true,
                    name: "remote-test",
                    provider: "ssh",
                    snapshot: snapshot("remote-test"),
                },
                {
                    enabled: true,
                    mcpEnabled: true,
                    name: "masked-test",
                    provider: "ssh",
                    snapshot: snapshot("masked-test"),
                },
            ];
        },
        async readLogs(name, query) {
            return query?.fromSeq === 4
                ? [{ at: "later", instanceName: name, message: "next\n", seq: 4, stream: "stderr" }]
                : [{ at: "now", instanceName: name, message: "hello\n", seq: 3, stream: "stdout" }];
        },
        async refresh(name) {
            return snapshot(name);
        },
        async snapshot(name) {
            return snapshot(name);
        },
        async watchEvents(name, watch) {
            assert.deepEqual(watch.eventTypes, ["log.appended"]);
            assert.equal(watch.fromSeq, 4);
            await watch.onEvent({ at: "later", instanceName: name, seq: 4, type: "log.appended" });
        },
    };
}

function invocation(
    output: string[] = [],
    references: Readonly<Record<string, CliModelInstanceReference | undefined>> = {
        "local-test": { current: true },
        "masked-test": undefined,
        "remote-test": { current: false, handle: "ih-remote" },
    },
    resolveTarget?: NonNullable<
        CliModelCommandInvocationContext["context"]["resolveInstanceTarget"]
    >,
): CliModelCommandInvocationContext {
    return {
        context: {
            async instanceReference(instance) {
                return references[instance];
            },
            ...(resolveTarget === undefined ? {} : { resolveInstanceTarget: resolveTarget }),
        },
        instance: "local-test",
        io: {
            async readInput() {
                return undefined;
            },
            async requestInput() {},
            async writeStderr(chunk) {
                output.push(`stderr:${chunk}`);
            },
            async writeStdout(chunk) {
                output.push(chunk);
            },
        },
        requestId: "request-1",
        signal: new AbortController().signal,
        workspace: "/workspace",
    };
}

const run = (
    cap: ExtensionInstanceObserveCapability,
    argv: readonly string[],
    inv: CliModelCommandInvocationContext,
    manage?: Parameters<typeof createInstanceCapabilityBinding>[1],
) =>
    projectCapabilityObjectToCli(
        instanceCapability.descriptor,
        createInstanceCapabilityBinding(cap, manage),
        "model",
    )(argv, inv);

test("Instance capability is strictly model-audience so it never shadows native devshell instance", () => {
    assert.equal(instanceCapabilityDescriptor.scopeLevel, "control");
    assert.equal(instanceCapabilityDescriptor.requiresWorkspace, false);
    for (const method of instanceCapabilityDescriptor.methods) {
        assert.deepEqual(method.audiences, ["model"]);
    }
});

test("Instance model list is Context-filtered and exposes handles only for remote instances", async () => {
    assert.deepEqual(await run(fakeCapability(), ["list"], invocation()), {
        kind: "text",
        text: "local-test\tready\tready=true\tcurrent=true\nremote-test\tready\tready=true\thandle=ih-remote\n",
    });
});

test("Instance model list and status omit handle column when reference has no handle (auto/stateless)", async () => {
    const autoInv = invocation([], {
        "local-test": { current: true },
        "masked-test": undefined,
        "remote-test": { current: false },
    });
    assert.deepEqual(await run(fakeCapability(), ["list"], autoInv), {
        kind: "text",
        text: "local-test\tready\tready=true\tcurrent=true\nremote-test\tready\tready=true\n",
    });
    assert.deepEqual(await run(fakeCapability(), ["status", "remote-test"], autoInv), {
        kind: "text",
        text: [
            "instance: remote-test",
            "status: ready",
            "ready: true",
            "daemonState: running",
            "connectionState: connected",
            "lastSeq: 3",
            "",
        ].join("\n"),
    });
});

test("Instance model list supports --tag filtering and prints instance tags", async () => {
    const base = fakeCapability();
    const taggedCap: ExtensionInstanceObserveCapability = {
        ...base,
        async list() {
            return (await base.list()).map((entry) =>
                entry.name === "remote-test"
                    ? { ...entry, tags: ["prod", "web"] }
                    : entry.name === "local-test"
                      ? { ...entry, tags: ["dev"] }
                      : entry,
            );
        },
    };
    const autoInv = invocation([], {
        "local-test": { current: true },
        "masked-test": undefined,
        "remote-test": { current: false },
    });
    assert.deepEqual(await run(taggedCap, ["list", "--tag", "prod"], autoInv), {
        kind: "text",
        text: "remote-test\tready\tready=true\ttags=prod,web\n",
    });
});

test("Instance model status exposes a remote handle and rejects masked instances", async () => {
    assert.deepEqual(await run(fakeCapability(), ["status", "remote-test"], invocation()), {
        kind: "text",
        text: [
            "instance: remote-test",
            "status: ready",
            "ready: true",
            "daemonState: running",
            "connectionState: connected",
            "lastSeq: 3",
            "handle: ih-remote",
            "",
        ].join("\n"),
    });
    await assert.rejects(
        run(fakeCapability(), ["status", "masked-test"], invocation()),
        /unavailable in the current Context/u,
    );
});

test("Instance logs do not read or watch an instance masked from the current Context", async () => {
    let reads = 0;
    let watches = 0;
    const cap: ExtensionInstanceObserveCapability = {
        ...fakeCapability(),
        async readLogs() {
            reads += 1;
            return [];
        },
        async watchEvents() {
            watches += 1;
        },
    };
    await assert.rejects(
        run(cap, ["logs", "masked-test", "-f"], invocation()),
        /unavailable in the current Context/u,
    );
    assert.equal(reads, 0);
    assert.equal(watches, 0);
});

test("Instance list hides records whose Context reference disappears during projection", async () => {
    assert.deepEqual(
        await run(
            fakeCapability(),
            ["list"],
            invocation([], {
                "local-test": { current: true },
                "masked-test": { current: false, handle: "ih-visible" },
                "remote-test": undefined,
            }),
        ),
        {
            kind: "text",
            text: "local-test\tready\tready=true\tcurrent=true\nmasked-test\tready\tready=true\thandle=ih-visible\n",
        },
    );
});

test("Instance model command has no Context-mutating connect subcommand", async () => {
    await assert.rejects(
        run(fakeCapability(), ["connect", "remote-test"], invocation()),
        /Unknown instance subcommand: connect/u,
    );
});

test("Instance model logs follow streams through public CLI I/O and Instance watchEvents", async () => {
    const output: string[] = [];
    assert.deepEqual(
        await run(fakeCapability(), ["logs", "local-test", "-f"], invocation(output)),
        {
            kind: "text",
            text: "",
        },
    );
    assert.deepEqual(output, ["[3] stdout hello\n", "[4] stderr next\n"]);
});

test("Instance model create forwards different provider drafts to the existing manage capability", async () => {
    const created: ExtensionJsonValue[] = [];
    const manage = {
        async create(draft: ExtensionJsonValue) {
            created.push(draft);
            return { enabled: false, name: (draft as { name: string }).name };
        },
    };
    const drafts = [
        { enabled: false, name: "local-new", provider: "local" },
        {
            enabled: false,
            name: "ssh-new",
            provider: "ssh",
            ssh: { command: "ssh example.invalid" },
        },
        { enabled: false, name: "reverse-new", provider: "reverse" },
        {
            container: { image: "alpine:latest", mode: "existingImage" },
            enabled: false,
            name: "docker-new",
            provider: "docker",
        },
        {
            container: { image: "alpine:latest", mode: "existingImage" },
            enabled: false,
            name: "podman-new",
            provider: "podman",
        },
    ];
    for (const draft of drafts) {
        assert.deepEqual(
            await run(fakeCapability(), ["create", JSON.stringify(draft)], invocation(), manage),
            {
                kind: "json",
                value: { enabled: false, name: draft.name },
            },
        );
    }
    assert.deepEqual(created, drafts);
});

test("Instance model create rejects invalid arguments before invoking management", async () => {
    let calls = 0;
    const manage = {
        async create() {
            calls++;
            return { enabled: false, name: "unexpected" };
        },
    };
    for (const argv of [
        ["create", "{}", "extra"],
        ["create", "{"],
        ["create", "null"],
        ["create", "42"],
        ["create", "true"],
        ["create", "[]"],
    ]) {
        await assert.rejects(run(fakeCapability(), argv, invocation(), manage), /instance create/u);
    }
    assert.equal(calls, 0);
    await assert.rejects(
        run(fakeCapability(), ["create", "{}"], invocation()),
        /instance\.manage/u,
    );
    const help = await run(fakeCapability(), ["help"], invocation());
    assert.equal(help.kind, "text");
    assert.match(help.text ?? "", /create/u);
});

test("Instance model create propagates management errors and rejects aborted calls", async () => {
    const failure = new Error("Host refused duplicate Instance");
    let calls = 0;
    const manage = {
        async create() {
            calls++;
            throw failure;
        },
    };
    const draft = JSON.stringify({ name: "duplicate", provider: "local" });
    await assert.rejects(
        run(fakeCapability(), ["create", draft], invocation(), manage),
        (error) => error === failure,
    );
    assert.equal(calls, 1);
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
        run(
            fakeCapability(),
            ["create", draft],
            { ...invocation(), signal: controller.signal },
            manage,
        ),
        (error) => error === controller.signal.reason,
    );
    assert.equal(calls, 1);
});

test("Instance model enable/disable/delete resolve targets with autoAttach:false and respect Context scope", async () => {
    const calls: string[] = [];
    const seenOptions: Array<{
        target: string;
        options?: { autoAttach?: boolean; includeDisabled?: boolean };
    }> = [];
    const manage = {
        async delete(name: string) {
            calls.push(`delete:${name}`);
        },
        async disable(name: string) {
            calls.push(`disable:${name}`);
        },
        async enable(name: string) {
            calls.push(`enable:${name}`);
        },
    };
    const inv = invocation([], undefined, async (target, options) => {
        seenOptions.push({ options, target });
        return target === "masked-test"
            ? undefined
            : { instance: target === "ih-remote" ? "remote-test" : target };
    });
    assert.deepEqual(await run(fakeCapability(), ["enable", "ih-remote"], inv, manage), {
        kind: "text",
        text: "Enabled instance ih-remote.",
    });
    assert.deepEqual(await run(fakeCapability(), ["disable", "ih-remote"], inv, manage), {
        kind: "text",
        text: "Disabled instance ih-remote.",
    });
    assert.deepEqual(await run(fakeCapability(), ["delete", "ih-remote"], inv, manage), {
        kind: "text",
        text: "Deleted instance ih-remote.",
    });
    assert.deepEqual(calls, ["enable:remote-test", "disable:remote-test", "delete:remote-test"]);
    assert.deepEqual(seenOptions, [
        { options: { autoAttach: false, includeDisabled: true }, target: "ih-remote" },
        { options: { autoAttach: false }, target: "ih-remote" },
        { options: { autoAttach: false, includeDisabled: true }, target: "ih-remote" },
    ]);
    await assert.rejects(
        run(fakeCapability(), ["delete", "masked-test"], inv, manage),
        /unavailable in the current Context/u,
    );
    // Fail closed for model callers when resolveInstanceTarget is missing.
    for (const op of ["enable", "disable", "delete"]) {
        await assert.rejects(
            run(fakeCapability(), [op, "remote-test"], invocation(), manage),
            /unavailable in the current Context/u,
        );
    }
});

test("Instance model env show/list respects Context ACL/mask projection and prints descriptions", async () => {
    const base = fakeCapability();
    const envRecord = {
        description: "Linux primary dev host",
        environments: [
            {
                description: "Remote verification host",
                instance: "remote-test",
                workspace: "/srv/remote-repo",
            },
            {
                description: "Masked host should be hidden",
                instance: "masked-test",
                workspace: "/srv/masked-repo",
            },
        ],
        filePath: "/tmp/env.toml",
        instance: "local-test",
        key: "abc123",
        version: 1 as const,
        workspace: "/repo",
    };
    const cap: ExtensionInstanceObserveCapability = {
        ...base,
        listEnvs: async () => [envRecord],
        resolveEnv: async (instance, workspace) =>
            instance === "local-test" && workspace === "/repo" ? envRecord : undefined,
    };
    const envInv = { ...invocation(), instance: "local-test", workspace: "/repo" };
    const expectedEnv = {
        kind: "text",
        text: [
            "local-test\t/repo\tready\tready=true\tcurrent=true\tdescription=Linux primary dev host",
            "remote-test\t/srv/remote-repo\tready\tready=true\thandle=ih-remote\tdescription=Remote verification host",
            "",
        ].join("\n"),
    };
    assert.deepEqual(await run(cap, ["env"], envInv), expectedEnv);
    assert.deepEqual(await run(cap, ["env", "show"], envInv), expectedEnv);
    assert.deepEqual(await run(cap, ["env", "list"], envInv), {
        kind: "text",
        text: "local-test:/repo\tmembers=2\tdescription=Linux primary dev host\n",
    });
    const hiddenEntryCap: ExtensionInstanceObserveCapability = {
        ...base,
        listEnvs: async () => [
            {
                description: "Secret entry host",
                environments: [
                    {
                        description: "Visible local peer",
                        instance: "local-test",
                        workspace: "/repo",
                    },
                ],
                filePath: "/tmp/secret-env.toml",
                instance: "masked-test",
                key: "def456",
                version: 1 as const,
                workspace: "/secret/repo",
            },
        ],
    };
    assert.deepEqual(await run(hiddenEntryCap, ["env", "list"], envInv), {
        kind: "text",
        text: "local-test:/repo\tmembers=1\tdescription=Visible local peer\n",
    });
});

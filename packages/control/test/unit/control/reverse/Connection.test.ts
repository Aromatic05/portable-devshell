import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";

import {
    ReverseConnections,
    type Instance,
    type ReverseConnectionIdentity,
} from "@portable-devshell/core";
import { asInstanceName, ReverseSseChannel, type Channel } from "@portable-devshell/shared";

import { ReverseCredentials } from "../../../../src/instance/reverse/Credentials.ts";
import { ReverseCredentialStore } from "../../../../src/instance/reverse/credential/Store.ts";
import { createTestObjectRegistry } from "../../../support/ObjectRegistry.ts";

class MemoryChannel implements Channel {
    readonly #closeListeners = new Set<(error?: Error) => void>();
    closed = false;

    close(error?: Error): void {
        if (this.closed) return;
        this.closed = true;
        for (const listener of [...this.#closeListeners]) listener(error);
    }

    onClose(listener: (error?: Error) => void): () => void {
        this.#closeListeners.add(listener);
        return () => this.#closeListeners.delete(listener);
    }

    onData(): () => void {
        return () => undefined;
    }

    async write(): Promise<void> {}
}

test("reverse credentials own enrollment and token authentication", async (t) => {
    const descriptor = reverseDescriptor();
    const instances = instanceLookup(descriptor);
    const objectRegistry = createTestObjectRegistry(t);
    const credentials = new ReverseCredentials({
        credentialStore: new ReverseCredentialStore(objectRegistry),
        objectRegistry,
        instanceRegistry: instances,
        publicBaseUrl: "https://controller.example.test/base",
    });

    const code = await credentials.createDeviceCode(descriptor.config.name);
    assert.equal(code.controllerUrl, "https://controller.example.test/base");
    const enrolled = await credentials.consumeDeviceCode(code.deviceCode);
    assert.equal(enrolled.instance, descriptor.config.name);
    assert.equal(
        await credentials.authenticate(
            descriptor.config.name,
            enrolled.deviceToken,
        ),
        descriptor,
    );
    await assert.rejects(
        credentials.authenticate(descriptor.config.name, "invalid-token"),
        (error: unknown) => hasCode(error, "reverse.deviceTokenInvalid"),
    );
});

test("core reverse transport owns connection generation replacement", async () => {
    const accepted: number[] = [];
    const descriptor = reverseDescriptor((generation) => {
        accepted.push(generation);
    });
    const connections = new ReverseConnections({
        instances: instanceLookup(descriptor),
    });

    const first = new MemoryChannel();
    const identityOne = identity(descriptor, 1);
    await connections.activate(identityOne, "wss", first);
    assert.deepEqual(accepted, [1]);

    const duplicate = new MemoryChannel();
    await assert.rejects(
        connections.activate(identityOne, "wss", duplicate),
        (error: unknown) => hasCode(error, "reverse.generationInvalid"),
    );
    assert.equal(duplicate.closed, true);

    const second = new MemoryChannel();
    await connections.activate(identity(descriptor, 2), "wss", second);
    assert.deepEqual(accepted, [1, 2]);
    connections.disconnect(descriptor.config.name);
    assert.equal(second.closed, true);
});

test("stalled WSS replacement does not steal active SSE upstream routing", async () => {
    let candidateEntered!: () => void;
    const entered = new Promise<void>((resolve) => { candidateEntered = resolve; });
    let finishCandidate!: () => void;
    const candidateGate = new Promise<void>((resolve) => { finishCandidate = resolve; });
    const descriptor = reverseDescriptor(async (generation) => {
        if (generation === 2) {
            candidateEntered();
            await candidateGate;
        }
    });
    const connections = new ReverseConnections({ instances: instanceLookup(descriptor) });
    const response = Object.assign(new EventEmitter(), {
        writableEnded: false,
        write: (_value: string) => true,
        end() { this.writableEnded = true; },
    });
    const old = new ReverseSseChannel(response as never, 0, {
        heartbeatIntervalMs: 60_000,
    });
    await connections.activate(identity(descriptor, 1), "sse", old);
    const incoming = new MemoryChannel();
    const replacement = connections.activate(identity(descriptor, 2), "wss", incoming);
    try {
        await entered;
        assert.deepEqual(connections.acceptUpstream(identity(descriptor, 1), {
            generation: 1,
            frames: [{ seq: 1, frame: Buffer.from("still-live").toString("base64") }],
        }), { acceptedThrough: 1, generation: 1 });
        assert.equal(old.closed, false);
    } finally {
        finishCandidate();
    }
    await replacement;
    assert.equal(old.closed, true);
    assert.equal(incoming.closed, false);
    connections.stop();
});

test("credential rotation disconnects the active core transport", async (t) => {
    const descriptor = reverseDescriptor();
    const instances = instanceLookup(descriptor);
    const connections = new ReverseConnections({ instances });
    const objectRegistry = createTestObjectRegistry(t);
    const credentials = new ReverseCredentials({
        credentialStore: new ReverseCredentialStore(objectRegistry),
        objectRegistry,
        instanceRegistry: instances,
        publicBaseUrl: "https://controller.example.test",
    });
    credentials.setDisconnectHandler((instance) =>
        connections.disconnect(instance),
    );

    const code = await credentials.createDeviceCode(descriptor.config.name);
    const enrolled = await credentials.consumeDeviceCode(code.deviceCode);
    const channel = new MemoryChannel();
    await credentials.runAuthenticated(
        descriptor.config.name,
        enrolled.deviceToken,
        async () => {
            await connections.activate(identity(descriptor, 1), "wss", channel);
        },
    );

    await credentials.rotateDeviceToken(descriptor.config.name);
    assert.equal(channel.closed, true);
});

test("re-enrollment only displaces the previous connection after replacement authenticates", async (t) => {
    const descriptor = reverseDescriptor();
    const instances = instanceLookup(descriptor);
    const connections = new ReverseConnections({ instances });
    const objectRegistry = createTestObjectRegistry(t);
    const credentials = new ReverseCredentials({
        credentialStore: new ReverseCredentialStore(objectRegistry),
        objectRegistry,
        instanceRegistry: instances,
        publicBaseUrl: "https://controller.example.test",
    });
    credentials.setDisconnectHandler((instance) =>
        connections.disconnect(instance),
    );
    const code = await credentials.createDeviceCode(descriptor.config.name);
    const oldCredential = await credentials.consumeDeviceCode(code.deviceCode);
    const oldChannel = new MemoryChannel();
    await credentials.runAuthenticated(
        descriptor.config.name,
        oldCredential.deviceToken,
        async () => {
            await connections.activate(identity(descriptor, 8), "wss", oldChannel);
        },
    );
    const newCode = await credentials.createDeviceCode(descriptor.config.name);
    const newCredential = await credentials.consumeDeviceCode(
        newCode.deviceCode,
    );
    assert.equal(oldChannel.closed, false);
    await credentials.authenticate(
        descriptor.config.name,
        oldCredential.deviceToken,
    );
    const newChannel = new MemoryChannel();
    await credentials.runAuthenticated(
        descriptor.config.name,
        newCredential.deviceToken,
        async (credentialReplacement) => {
            await connections.activate(identity(descriptor, 1), "wss", newChannel, {
                credentialReplacement,
            });
        },
    );
    assert.equal(oldChannel.closed, true);
    assert.equal(newChannel.closed, false);
    await assert.rejects(
        credentials.authenticate(
            descriptor.config.name,
            oldCredential.deviceToken,
        ),
        (error: unknown) => hasCode(error, "reverse.deviceTokenInvalid"),
    );
});

test("failed reverse connection activation preserves the previous live channel", async () => {
    const descriptor = reverseDescriptor((generation) => {
        if (generation === 2) throw new Error("injected failed handshake");
    });
    const connections = new ReverseConnections({ instances: instanceLookup(descriptor) });
    const oldChannel = new MemoryChannel();
    await connections.activate(identity(descriptor, 9), "wss", oldChannel);
    const failed = new MemoryChannel();
    await assert.rejects(connections.activate(identity(descriptor, 2), "wss", failed, {
        credentialReplacement: true,
    }), /injected failed handshake/u);
    assert.equal(failed.closed, true);
    assert.equal(oldChannel.closed, false);
    connections.disconnect(descriptor.config.name);
    assert.equal(oldChannel.closed, true);
});

function reverseDescriptor(
    onAttach: (generation: number) => void | Promise<void> = () => undefined,
) {
    // Only the fields observed by ReverseConnections are implemented here.
    const descriptor: Instance = {
        config: {
            name: asInstanceName("remote-test"),
            provider: "reverse" as const,
        },
        lifecycle: {
            acquireLease() {
                return { instance: descriptor, release() {} };
            },
        },
        provision: {
            reverseConnection: {
                async attach(_channel: Channel, input: { generation: number }) {
                    await onAttach(input.generation);
                },
            },
        },
    } as unknown as Instance;
    return descriptor;
}

function instanceLookup(descriptor: Instance) {
    return {
        get(name: string) {
            return name === descriptor.config.name ? descriptor : undefined;
        },
    };
}

function identity(
    descriptor: Instance,
    generation: number,
): ReverseConnectionIdentity {
    return { descriptor, generation };
}

function hasCode(error: unknown, code: string): boolean {
    return (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        (error as { code?: unknown }).code === code
    );
}

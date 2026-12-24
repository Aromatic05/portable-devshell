import { EventEmitter } from "node:events";
import { join } from "node:path";
import type { TestContext } from "node:test";

import { type Instance, type ReverseConnectionIdentity } from "@portable-devshell/core";
import {
    ControlPathHome,
    ReverseSseChannel,
    asInstanceName,
    type Channel,
} from "@portable-devshell/shared";

import { ReverseCredentialStore } from "../../../../src/instance/reverse/credential/Store.ts";
import { barrier, deferred } from "../../../support/Async.ts";
import {
    CallbackChannel,
    MemoryChannel,
    createMemoryChannelPair,
} from "../../../support/MemoryChannel.ts";
import { createTestObjectRegistry } from "../../../support/ObjectRegistry.ts";
import { createTestTempDirectory } from "../../../../../../test/TestTempDirectory.ts";

export { CallbackChannel, MemoryChannel, barrier, createMemoryChannelPair, deferred };

export const hasCode = (error: unknown, code: string): boolean =>
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === code;

export async function createCredentialFixture(
    t: TestContext,
    prefix: string,
    defaultInstance = "remote-test",
) {
    const home = await createTestTempDirectory(prefix);
    const database = join(new ControlPathHome(home).controlHomeDir, "control.sqlite3");
    const open = () => {
        const registry = createTestObjectRegistry(t, database);
        return { registry, store: new ReverseCredentialStore(registry) };
    };
    const { registry, store } = open();
    const enroll = async (name = defaultInstance) =>
        (await store.consumeDeviceCode((await store.createDeviceCode(name)).deviceCode))
            .deviceToken;
    return { database, enroll, home, open: () => open().store, registry, store };
}

export function createMockReverseInstance(
    name = "remote-test",
    onAttach: (
        channel: Channel,
        generation: number,
        signal: AbortSignal,
    ) => void | Promise<void> = () => undefined,
) {
    let acquired = 0;
    let released = 0;
    const instance: Instance = {
        config: { name: asInstanceName(name), provider: "reverse" as const },
        lifecycle: {
            acquireLease() {
                acquired += 1;
                return {
                    instance,
                    release() {
                        released += 1;
                    },
                };
            },
        },
        provision: {
            reverseConnection: {
                async attach(channel: Channel, input: { generation: number; signal: AbortSignal }) {
                    await onAttach(channel, input.generation, input.signal);
                },
            },
        },
    } as unknown as Instance;
    return {
        instance,
        leases: () => ({ acquired, released }),
        lookup: {
            get: (candidate: string) => (candidate === instance.config.name ? instance : undefined),
        },
    };
}

export function createMockSseChannel(t: TestContext) {
    const received: string[] = [];
    const events = new EventEmitter();
    const response = Object.assign(events, {
        writableEnded: false,
        write: () => true,
        end() {
            this.writableEnded = true;
            events.emit("close");
        },
    });
    const value = new ReverseSseChannel(response as never, 0, { heartbeatIntervalMs: 60_000 });
    value.onData((bytes) => received.push(Buffer.from(bytes).toString()));
    t.after(() => value.close());
    return { received, value };
}

export const reverseIdentity = (
    descriptor: Instance,
    generation: number,
    credentialId?: string,
): ReverseConnectionIdentity => ({
    descriptor,
    generation,
    ...(credentialId === undefined ? {} : { credentialId }),
});

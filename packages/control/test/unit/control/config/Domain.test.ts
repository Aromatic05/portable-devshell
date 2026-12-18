import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

import type { JsonValue } from "@portable-devshell/shared";
import { ConfigDomainController } from "../../../../src/config/domain/index.ts";
import { ConfigRegistry } from "../../../../src/config/domain/Registry.ts";
import { ObjectRegistry } from "../../../../src/object/Public.ts";
import { setConfigPathValue } from "../../../../src/config/Path.ts";
import { createTestTempDirectory } from "../../../../../../test/TestTempDirectory.ts";

const schema = {
    additionalProperties: false,
    properties: {
        enabled: { type: "boolean" },
        name: { type: "string" },
    },
    required: ["enabled"],
    type: "object",
};

function definition(generation: string) {
    return {
        defaultValue: { enabled: false },
        id: "example",
        owner: {
            extensionId: "example",
            generation,
            kind: "extension" as const,
        },
        schema,
    };
}

test("Config registry validates schema defaults and replaces one Extension owner across generations", () => {
    const registry = new ConfigRegistry([definition("gen-a")]);

    assert.deepEqual(registry.require("example").defaultValue, {
        enabled: false,
    });
    registry.replace({
        ...definition("gen-b"),
        defaultValue: { enabled: true, name: "new" },
    });
    assert.deepEqual(registry.require("example").owner, {
        extensionId: "example",
        generation: "gen-b",
        kind: "extension",
    });
    assert.throws(
        () =>
            registry.replace({
                ...definition("gen-c"),
                defaultValue: { name: "missing-required-field" },
            }),
        /defaultValue does not match/u,
    );
});

test("Config path writes never traverse inherited objects", () => {
    const inherited = { nested: { polluted: false } };
    const root = Object.create(inherited) as Record<string, never>;

    setConfigPathValue(root, ["nested", "polluted"], true);

    assert.equal(inherited.nested.polluted, false);
    assert.deepEqual(root.nested, { polluted: true });
    assert.equal(Object.hasOwn(root, "nested"), true);
});

test("Config domain controller reads defaults, persists atomically, validates writes, and fences stale generations", async () => {
    const directory = await createTestTempDirectory("config-domain");
    const dbPath = join(directory, "control.sqlite3");
    const objectRegistry = new ObjectRegistry(dbPath);
    const state = objectRegistry.state<Readonly<Record<string, JsonValue>> | null>(
        "/config/extensions/example",
        "config.extension",
        null,
        "sqlite",
    );
    const store = {
        read: () => state.get() ?? undefined,
        write: async (value: Readonly<Record<string, JsonValue>>) => {
            await state.update(() => value);
        },
    };
    const registry = new ConfigRegistry([definition("gen-a")]);
    const mutationRunner = {
        runExclusive: <T>(op: () => Promise<T>) =>
            objectRegistry.withResourceLock("config.toml", op),
    };
    const controller = new ConfigDomainController({
        definition: definition("gen-a"),
        mutationRunner,
        registry,
        store,
    });

    try {
        assert.deepEqual(await controller.read(), { enabled: false });
        assert.deepEqual(await controller.write({ enabled: true, name: "saved" }), {
            enabled: true,
            name: "saved",
        });
        assert.deepEqual(state.get(), {
            enabled: true,
            name: "saved",
        });

        await assert.rejects(
            async () => await controller.write({ enabled: "yes" } as never),
            /value does not match/u,
        );

        registry.replace(definition("gen-b"));
        assert.deepEqual(await controller.read(), {
            enabled: true,
            name: "saved",
        });
        await assert.rejects(
            async () => await controller.write({ enabled: false }),
            /not writable/u,
        );

        const replacement = new ConfigDomainController({
            definition: definition("gen-b"),
            mutationRunner,
            registry,
            store,
        });
        assert.deepEqual(await replacement.read(), {
            enabled: true,
            name: "saved",
        });
    } finally {
        objectRegistry.dispose();
        await rm(directory, { force: true, recursive: true });
    }
});

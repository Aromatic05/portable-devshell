import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import type { ExtensionContext } from "@portable-devshell/extension";

import { activate, secretCapabilityDescriptor } from "../../src/builtin/index.ts";

test("Secret Extension registers capability.objects, toolcall.rewrite, and skill.entries", async () => {
    const registrations: Array<{ id: string; pointId: string }> = [];
    activate({
        capabilities: {},
        register(point: { id: string }, id: string) {
            registrations.push({ id, pointId: point.id });
        },
    } as unknown as ExtensionContext);

    assert.deepEqual(registrations, [
        { id: "secret", pointId: "capability.objects" },
        { id: "secret", pointId: "toolcall.rewrite" },
        { id: "devshell-secret", pointId: "skill.entries" },
    ]);

    const manifest = JSON.parse(
        await readFile(
            new URL("../../dist/builtin/devshell-extension.json", import.meta.url),
            "utf8",
        ),
    ) as { extensions?: Record<string, unknown> };
    assert.deepEqual(Object.keys(manifest.extensions ?? {}).sort(), [
        "capability.objects",
        "skill.entries",
        "toolcall.rewrite",
    ]);
    assert.deepEqual(manifest.extensions?.["capability.objects"], [
        secretCapabilityDescriptor,
    ]);
    assert.deepEqual(manifest.extensions?.["toolcall.rewrite"], [
        { hook: "100-secret-mask", id: "secret" },
    ]);
    assert.deepEqual(manifest.extensions?.["skill.entries"], [
        { directory: "skills/devshell-secret", id: "devshell-secret" },
    ]);
});

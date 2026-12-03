import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import type { ExtensionContext } from "@portable-devshell/extension";

import { activate } from "../../src/builtin/index.ts";

test("Secret Extension declares and activates one toolcall.rewrite binding", async () => {
    const registrations: Array<{ id: string; pointId: string }> = [];
    activate({
        capabilities: {},
        register(point: { id: string }, id: string) {
            registrations.push({ id, pointId: point.id });
        },
    } as unknown as ExtensionContext);

    assert.deepEqual(registrations, [
        { id: "secret", pointId: "cli.native-commands" },
        { id: "secret", pointId: "cli.model-commands" },
        { id: "secret", pointId: "toolcall.rewrite" },
        { id: "secret", pointId: "code.objects" },
        { id: "devshell-secret", pointId: "skill.entries" },
    ]);

    const manifest = JSON.parse(
        await readFile(
            new URL("../../src/builtin/devshell-extension.json", import.meta.url),
            "utf8",
        ),
    ) as { extensions?: Record<string, unknown> };
    assert.deepEqual(manifest.extensions?.["toolcall.rewrite"], [
        { hook: "100-secret-mask", id: "secret" },
    ]);
});

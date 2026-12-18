import { projectCapabilityObjectToCli } from "@portable-devshell/extension/capability";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { parseExtensionManifest } from "@portable-devshell/extension";

import {
    accessCapability,
    accessCapabilityDescriptor,
    createAccessCapabilityBinding,
} from "../../src/builtin/AccessCapability.js";
import type { AccessRuntime } from "../../src/builtin/AccessRuntime.js";

test("Access Extension manifest is eager, process-managed, and declares Config ownership and Core reads", async () => {
    const manifest = parseExtensionManifest(
        JSON.parse(
            await readFile(
                new URL("../../src/builtin/devshell-extension.json", import.meta.url),
                "utf8",
            ),
        ),
    );

    assert.equal(manifest.id, "access");
    assert.equal(manifest.activation, "eager");
    assert.deepEqual(manifest.capabilities, ["processes", "config.core"]);
    assert.deepEqual(manifest.config?.default, { endpoints: [] });
    assert.equal(manifest.config?.coreAccess?.["mcp.listenPort"], "read");
    assert.equal(manifest.config?.coreAccess?.["mcp.publicBaseUrl"], "read-write");
    assert.equal(manifest.config?.coreAccess?.["web.listenPort"], "read");
    assert.equal(manifest.config?.coreAccess?.["web.publicBaseUrl"], "read-write");
    assert.deepEqual(Object.keys(manifest.extensions).sort(), [
        "capability.objects",
        "tui.pages",
        "web.applications",
        "web.pages",
    ]);
    assert.deepEqual(manifest.extensions["capability.objects"], [{ id: "access" }]);
    assert.equal(accessCapabilityDescriptor.id, "access");
    assert.equal(accessCapabilityDescriptor.scopeLevel, "control");
    assert.equal(accessCapabilityDescriptor.requiresWorkspace, false);
});

test("Access capability CLI projects cloudflare url, show, web, set, enable/disable, remove, and reload", async () => {
    const rec = {
        enabled: true,
        id: "demo",
        origin: "http://127.0.0.1:1/",
        provider: "ssh",
        state: "running",
        target: "mcp",
    };
    const calls: string[] = [];
    const runtime = {
        get: (id: string) => (id === "demo" ? rec : undefined),
        list: () => [rec],
        async reload() {
            calls.push("reload");
        },
        async remove(id: string) {
            calls.push(`remove:${id}`);
            return { id, removed: true };
        },
        async setEnabled(id: string, enabled: boolean) {
            calls.push(`enabled:${id}:${enabled}`);
            return { ...rec, enabled };
        },
        async setPublicUrl(id: string, url: string) {
            calls.push(`url:${id}:${url}`);
            return { ...rec, id, publicUrl: url };
        },
        async upsert(value: unknown) {
            calls.push(`upsert:${(value as { id: string }).id}`);
            return rec;
        },
    } as unknown as AccessRuntime;
    const cli = projectCapabilityObjectToCli(
        accessCapability.descriptor,
        createAccessCapabilityBinding(runtime),
        "native",
    );
    const owner = { localOwner: true, requestId: "r", signal: new AbortController().signal };
    const caller = { localOwner: false, requestId: "r", signal: new AbortController().signal };

    assert.deepEqual(await cli(["web"], caller), {
        kind: "json",
        value: { available: true, webPath: "extensions/access/" },
    });
    assert.deepEqual(await cli(["show", "demo"], caller), { kind: "json", value: rec });
    assert.deepEqual(await cli(["show", "missing"], caller), { kind: "json", value: null });
    const cf = await cli(["cloudflare", "url", "https://mcp.example.test"], owner);
    assert.equal(cf.kind, "text");
    if (cf.kind === "text") assert.match(cf.text, /Public URL: https:\/\/mcp\.example\.test/u);
    assert.equal((await cli(["set", '{"id":"demo"}'], owner)).kind, "json");
    assert.equal((await cli(["enable", "demo"], owner)).kind, "json");
    assert.equal((await cli(["disable", "demo"], owner)).kind, "json");
    assert.deepEqual(await cli(["remove", "demo"], owner), {
        kind: "json",
        value: { id: "demo", removed: true },
    });
    assert.deepEqual(await cli(["reload"], owner), { kind: "json", value: { reloaded: true } });
    assert.deepEqual(calls, [
        "url:cloudflare-mcp:https://mcp.example.test",
        "upsert:demo",
        "enabled:demo:true",
        "enabled:demo:false",
        "remove:demo",
        "reload",
    ]);
    await assert.rejects(cli(["reload"], caller), /Owner authority/u);
});

import assert from "node:assert/strict";
import test from "node:test";

import type { ExtensionManifest } from "@portable-devshell/extension";
import { objects as capabilityObjects } from "@portable-devshell/extension/capability";

import { ExtensionCatalog } from "../../../../../src/extension/discovery/Catalog.ts";
import { createControlExtensionPointRegistry } from "../../../../../src/extension/registration/Points.ts";
import { capDecl, capManifest } from "../host/SandboxHarness.ts";

const POINT = capabilityObjects.id;
const manifest = (id: string, generation: string, extensions: ExtensionManifest["extensions"]): ExtensionManifest =>
    capManifest(id, generation, { extensions, name: `${id}-${generation}` });

test("Extension catalog validates domain declarations without runtime bindings", () => {
    const catalog = new ExtensionCatalog(createControlExtensionPointRegistry());
    const exampleCap = capDecl("example", { summary: "Run example." });
    catalog.replace("example", "a", manifest("example", "a", {
        [POINT]: [exampleCap],
        "web.applications": [{ id: "example-web", title: "Example Web" }],
    }));

    assert.equal(catalog.getExtension("example")?.manifest.name, "example-a");
    assert.deepEqual(catalog.get(POINT, "example"), {
        declaration: exampleCap, extensionId: "example", generation: "a", id: "example", pointId: POINT,
    });
    assert.deepEqual(catalog.get("web.applications", "example-web")?.declaration, {
        id: "example-web", title: "Example Web",
    });
});

test("Extension catalog rejects unsupported or invalid point declarations before activation", () => {
    const catalog = new ExtensionCatalog(createControlExtensionPointRegistry());
    assert.throws(
        () => catalog.replace("example", "a", manifest("example", "a", { "future.unknown": [{ id: "future" }] })),
        /unsupported Extension Point future\.unknown/u,
    );
    assert.throws(
        () => catalog.replace("example", "a", manifest("example", "a", { "web.applications": [{ id: "example", title: "" }] })),
        /title must be a non-empty trimmed string/u,
    );
    assert.throws(
        () => catalog.replace("example", "a", manifest("example", "a", { [POINT]: [{ id: "example", irVersion: 1, methods: [], scopeLevel: "control", summary: "" }] })),
        /requires a non-empty summary/u,
    );
    assert.equal(catalog.getExtension("example"), undefined);
});

test("Extension catalog permits independent points with the same id", () => {
    const catalog = new ExtensionCatalog(createControlExtensionPointRegistry());
    catalog.replace("overlay", "a", manifest("overlay", "a", {
        [POINT]: [capDecl("status", { summary: "Status capability." })],
        "web.applications": [{ id: "status", title: "Status Web" }],
    }));
    assert.equal(catalog.get(POINT, "status")?.declaration.id, "status");
    assert.equal(catalog.get("web.applications", "status")?.declaration.title, "Status Web");
});

test("Extension catalog detects conflicts across inactive Extensions and keeps replacement atomic", () => {
    const catalog = new ExtensionCatalog(createControlExtensionPointRegistry());
    catalog.replace("first", "a", manifest("first", "a", { [POINT]: [capDecl("shared")] }));

    assert.throws(
        () => catalog.replace("second", "a", manifest("second", "a", { [POINT]: [capDecl("shared")] })),
        /registration conflict for capability\.objects\/shared: second and first/u,
    );
    assert.equal(catalog.get(POINT, "shared")?.extensionId, "first");

    assert.throws(
        () => catalog.replace("first", "b", manifest("first", "b", { [POINT]: [{ id: "shared", irVersion: 1, methods: [], scopeLevel: "control", summary: "" }] })),
        /requires a non-empty summary/u,
    );
    assert.equal(catalog.getExtension("first")?.generation, "a");
    assert.equal(catalog.get(POINT, "shared")?.generation, "a");
});

test("Extension catalog replacement and removal update static routing without bindings", () => {
    const catalog = new ExtensionCatalog(createControlExtensionPointRegistry());
    catalog.replace("example", "a", manifest("example", "a", { [POINT]: [capDecl("old")] }));
    catalog.replace("example", "b", manifest("example", "b", { [POINT]: [capDecl("new")] }));

    assert.equal(catalog.get(POINT, "old"), undefined);
    assert.equal(catalog.get(POINT, "new")?.generation, "b");

    catalog.remove("example");
    assert.equal(catalog.getExtension("example"), undefined);
    assert.equal(catalog.get(POINT, "new"), undefined);
});

for (const pointId of ["control.routes", "control.streams"]) {
    test(`Catalog rejects distinct IDs at the same address across ${pointId} and operations`, () => {
        const catalog = new ExtensionCatalog(createControlExtensionPointRegistry());
        const address = { module: "messages", operation: "read", scope: "instance" };
        catalog.replace("first", "a", manifest("first", "a", { "control.routes": [{ ...address, id: "first" }] }));
        const conflict = manifest("second", "b", { [pointId]: [{ ...address, id: "second" }] });
        assert.throws(() => catalog.assertCanReplace("second", "b", conflict), /registered more than once/);
        assert.throws(() => catalog.replace("second", "b", conflict), /registered more than once/);
        assert.equal(catalog.getExtension("second"), undefined);
        assert.equal(catalog.getExtension("first")!.generation, "a");
        assert.throws(() => catalog.replace("first", "b", manifest("first", "b", {
            [pointId]: [{ ...address, id: "one" }, { ...address, id: "two" }],
        })), /registered more than once/);
        catalog.replace("first", "b", manifest("first", "b", { [pointId]: [{ ...address, id: "replacement" }] }));
        catalog.replace("second", "b", manifest("second", "b", {
            [pointId]: [
                { ...address, id: "control", scope: "control" },
                { ...address, id: "settings", module: "settings" },
                { ...address, id: "write", operation: "write" },
            ],
        }));
        assert.equal(catalog.getExtension("first")!.generation, "b");
        assert.equal(catalog.list(pointId).length, 4);
    });
}

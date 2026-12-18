import assert from "node:assert/strict";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

import type { ExtensionManifest } from "@portable-devshell/extension";
import { objects as capabilityObjects } from "@portable-devshell/extension/capability";
import { entries as skillEntries } from "@portable-devshell/extension/skill";
import { applications } from "@portable-devshell/extension/web";

import { createControlExtensionPointRegistry } from "../../../../../src/extension/registration/Points.ts";
import { ExtensionRegistrationBuilder } from "../../../../../src/extension/registration/Registration.ts";
import { createTestTempDirectory } from "../../../../../../../test/TestTempDirectory.ts";
import { capDecl, capManifest } from "../host/SandboxHarness.ts";

function manifest(): ExtensionManifest {
    return capManifest("example", "1.0.0", {
        extensions: {
            [capabilityObjects.id]: [capDecl("example")],
            "web.applications": [{ id: "example", title: "Example" }],
        },
        name: "Example",
    });
}

test("Extension registration finalization requires exact declared bindings and validates domain resources", async (t) => {
    const root = await createTestTempDirectory("extension-registration");
    t.after(async () => await rm(root, { force: true, recursive: true }));
    await mkdir(join(root, "web"), { recursive: true });
    const builder = new ExtensionRegistrationBuilder(
        manifest(),
        root,
        createControlExtensionPointRegistry(),
    );
    const capability = { invoke: async () => "ok" };
    const web = Object.freeze({
        source: Object.freeze({ directory: "web", kind: "files" as const }),
    });

    builder.register(capabilityObjects, "example", capability);
    builder.register(applications, "example", web);
    const registrations = await builder.finalize();

    assert.equal(registrations.get(capabilityObjects.id, "example")?.binding, capability);
    assert.equal(registrations.get("web.applications", "example")?.binding, web);
    assert.deepEqual(
        registrations.list(capabilityObjects.id).map(({ id }) => id),
        ["example"],
    );
});

test("Extension registration rejects undeclared, duplicate, and invalid bindings", async () => {
    const builder = new ExtensionRegistrationBuilder(
        manifest(),
        "/unused",
        createControlExtensionPointRegistry(),
    );
    assert.throws(
        () => builder.register(capabilityObjects, "other", { invoke: async () => "bad" }),
        /registered undeclared capability\.objects\/other/u,
    );
    builder.register(capabilityObjects, "example", { invoke: async () => "ok" });
    assert.throws(
        () => builder.register(capabilityObjects, "example", { invoke: async () => "duplicate" }),
        /more than once/u,
    );

    const invalid = new ExtensionRegistrationBuilder(
        manifest(),
        "/unused",
        createControlExtensionPointRegistry(),
    );
    assert.throws(
        () => invalid.registerById("web.applications", "example", { source: { kind: "endpoint" } }),
        /must provide resolve/u,
    );
    assert.throws(
        () => invalid.registerById(capabilityObjects.id, "example", {}),
        /binding must implement invoke\(\)/u,
    );
});

test("Extension registration preserves point-specific declaration ids", () => {
    const base = manifest();
    const builder = new ExtensionRegistrationBuilder(
        {
            ...base,
            extensions: {
                ...base.extensions,
                "skill.entries": [{ id: "status-read" }],
            },
        },
        "/unused",
        createControlExtensionPointRegistry(),
    );

    builder.register(skillEntries, "status-read", { directory: "skills/status-read" });
});

test("Extension registration rejects a manifest declaration that activate did not bind", async (t) => {
    const root = await createTestTempDirectory("extension-registration-missing");
    t.after(async () => await rm(root, { force: true, recursive: true }));
    const builder = new ExtensionRegistrationBuilder(
        manifest(),
        root,
        createControlExtensionPointRegistry(),
    );
    builder.register(capabilityObjects, "example", { invoke: async () => "ok" });
    await assert.rejects(
        builder.finalize(),
        /declares web\.applications\/example but did not bind it/u,
    );
});

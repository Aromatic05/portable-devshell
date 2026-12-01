import assert from "node:assert/strict";
import test from "node:test";

import { normalizeConfigInstanceDraft } from "@portable-devshell/shared";

import { ControlInstanceTomlDocument } from "../../../../src/config/store/document/Instance.js";
import {
    assertEntryInstanceAllowedTarget,
    assertEntryInstanceCanCreateInstance,
    canEntryInstanceCreateInstance,
    filterAllowedRemoteInstances,
    isEntryInstanceAllowedTarget,
    isEntryInstanceRemoteEnabled,
    readInstanceRemoteAcl,
} from "../../../../src/instance/Access.js";

function registryOf(entries: Record<string, readonly string[] | undefined>) {
    const map = new Map(
        Object.entries(entries).map(([name, remoteAcl]) => [
            name,
            { config: { name, ...(remoteAcl === undefined ? {} : { remoteAcl }) } },
        ]),
    );
    return {
        get(name: string) {
            return map.get(name) as never;
        },
    };
}

test("instance remote ACL enforces allowlists, wildcards, non-transitivity, and create gate", () => {
    const registry = registryOf({
        "entry-wild": ["*"],
        "entry-tenant": ["worker-a"],
        "entry-locked": [],
        "worker-a": ["worker-b"],
        "worker-b": ["*"],
    });

    assert.deepEqual(readInstanceRemoteAcl(registry, "entry-wild"), ["*"]);
    assert.deepEqual(readInstanceRemoteAcl(registry, "entry-tenant"), ["worker-a"]);
    assert.deepEqual(readInstanceRemoteAcl(registry, "entry-locked"), []);

    assert.equal(isEntryInstanceRemoteEnabled(registry, "entry-wild"), true);
    assert.equal(isEntryInstanceRemoteEnabled(registry, "entry-tenant"), true);
    assert.equal(isEntryInstanceRemoteEnabled(registry, "entry-locked"), false);

    // Non-transitive: entry-tenant allows worker-a, worker-a allows worker-b,
    // but entry-tenant must not reach worker-b.
    assert.equal(isEntryInstanceAllowedTarget(registry, "entry-tenant", "entry-tenant"), true);
    assert.equal(isEntryInstanceAllowedTarget(registry, "entry-tenant", "worker-a"), true);
    assert.equal(isEntryInstanceAllowedTarget(registry, "entry-tenant", "worker-b"), false);
    assert.throws(
        () => assertEntryInstanceAllowedTarget(registry, "entry-tenant", "worker-b"),
        /not accessible from entry-tenant/u,
    );

    // Filter discovery candidates by entry ACL.
    const candidates = [
        { name: "entry-tenant" },
        { name: "worker-a" },
        { name: "worker-b" },
    ];
    assert.deepEqual(
        filterAllowedRemoteInstances(registry, "entry-tenant", candidates).map((c) => c.name),
        ["entry-tenant", "worker-a"],
    );
    assert.deepEqual(
        filterAllowedRemoteInstances(registry, "entry-locked", candidates).map((c) => c.name),
        ["entry-tenant"].filter(() => false),
    );
    assert.deepEqual(
        filterAllowedRemoteInstances(registry, "entry-locked", [
            { name: "entry-locked" },
            { name: "worker-a" },
        ]).map((c) => c.name),
        ["entry-locked"],
    );

    // Only "*" grants instance creation authority.
    assert.equal(canEntryInstanceCreateInstance(registry, "entry-wild"), true);
    assert.equal(canEntryInstanceCreateInstance(registry, "entry-tenant"), false);
    assert.equal(canEntryInstanceCreateInstance(registry, "entry-locked"), false);
    assert.doesNotThrow(() => assertEntryInstanceCanCreateInstance(registry, "entry-wild"));
    assert.throws(
        () => assertEntryInstanceCanCreateInstance(registry, "entry-tenant"),
        /security\.remote = \["\*"\]/u,
    );
});

test("ControlInstanceTomlDocument round-trips v4 security.remote and defaults missing field", () => {
    const codec = new ControlInstanceTomlDocument();
    const decodedDefault = normalizeConfigInstanceDraft(
        codec.decode({
            version: 4,
            name: "demo-local",
            provider: "local",
            security: { mode: "disabled" },
        }),
    );
    assert.deepEqual(decodedDefault.security.remote, ["*"]);

    const decodedScoped = normalizeConfigInstanceDraft(
        codec.decode({
            version: 4,
            name: "tenant-local",
            provider: "local",
            security: { mode: "workspace", remote: ["worker-a"] },
        }),
    );
    assert.deepEqual(decodedScoped.security, {
        mode: "workspace",
        remote: ["worker-a"],
    });

    const encoded = codec.encode(decodedScoped);
    assert.deepEqual(encoded.security, {
        mode: "workspace",
        remote: ["worker-a"],
    });
});
